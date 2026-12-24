// SPDX-License-Identifier: GPL-2.0-or-later
//! ViaLink's MCP server for AI apps: Streamable HTTP on 127.0.0.1, POST
//! only (no SSE stream, no sessions). This side only does HTTP; every
//! JSON-RPC message goes to the page as an `mcp-request` event and the page
//! answers it with `mcp_respond` (src/app/mcp/bridge.ts), so the tools
//! (src/mcp/tools.ts) act on the keyboard open in ViaLink, through its one
//! RequestQueue and into its undo history.
//!
//! The HTTP rules are src/mcp/http.ts's (the Node test server applies those,
//! and the smoke test checks them); keep the two in step:
//! - only /mcp; Host must be 127.0.0.1, localhost or [::1] on our port, and
//!   an Origin header, if any, must be our own (DNS rebinding);
//! - with a token set, `Authorization: Bearer <token>`;
//! - POST one JSON-RPC message: 200 with the answer, or 202 for a
//!   notification; any other method gets 405.
//!
//! A plain HTTP/1.1 handler on std::net, one thread per connection and
//! `Connection: close`, so the app needs no web server crate. Port and token
//! live in mcp.json in the app's config folder. On or off is the page's to
//! say: the server is the "MCP server for AI apps" extension, off by default,
//! and its switch in the Extensions dialog turns it on (mcp_set_settings), so
//! the app always starts with the server off until the page asks for it.
//!
//! The layout-file commands give the tools' backups and exports a place on
//! disk (the app's data folder, mcp/backups and mcp/exports) and let them
//! read and write .vil/.vialink files where the user names one.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

pub const DEFAULT_PORT: u16 = 8425;
const MCP_PATH: &str = "/mcp";
const REQUEST_EVENT: &str = "mcp-request";
/// Sent to the page whenever the server starts, stops or fails.
pub const STATUS_EVENT: &str = "mcp-status";
const SETTINGS_FILE: &str = "mcp.json";
const MAX_HEAD: u64 = 16 * 1024;
/// Same as src/mcp/http.ts MAX_BODY.
const MAX_BODY: usize = 8 * 1024 * 1024;
/// How long a tool call may take: `unlock` waits up to 120 s for the user.
const REPLY_TIMEOUT: Duration = Duration::from_secs(180);
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const ACCEPT_POLL: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    pub port: u16,
    /// Empty: no token needed.
    pub token: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: false,
            port: DEFAULT_PORT,
            token: String::new(),
        }
    }
}

/// What the settings dialog shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    settings: Settings,
    running: bool,
    url: String,
    error: Option<String>,
}

struct Running {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Running {
    fn shut_down(mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct Inner {
    settings: Settings,
    running: Option<Running>,
    error: Option<String>,
}

/// What connection threads share: the page's pending answers.
struct Shared {
    app: AppHandle,
    pending: Mutex<HashMap<u64, Sender<Option<String>>>>,
    next_id: AtomicU64,
    /// Set once the page listens for requests (`mcp_bridge_ready`).
    ready: AtomicBool,
}

/// Managed state.
pub struct McpState {
    inner: Mutex<Inner>,
    shared: Arc<Shared>,
}

#[derive(Clone, Serialize)]
struct RequestPayload {
    id: u64,
    body: String,
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(SETTINGS_FILE))
}

fn load_settings(app: &AppHandle) -> Settings {
    settings_path(app)
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Writes mcp.json readable by this user only (it holds the token).
fn save_settings(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app).ok_or("no config folder")?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path).map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())
}

impl McpState {
    /// Loads the settings, with the server off until the page turns it on.
    pub fn start(app: &AppHandle) -> McpState {
        let settings = Settings {
            enabled: false,
            ..load_settings(app)
        };
        let state = McpState {
            inner: Mutex::new(Inner {
                settings,
                running: None,
                error: None,
            }),
            shared: Arc::new(Shared {
                app: app.clone(),
                pending: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(1),
                ready: AtomicBool::new(false),
            }),
        };
        {
            let mut inner = state.inner.lock().unwrap();
            state.restart(&mut inner);
        }
        state
    }

    pub fn enabled(&self) -> bool {
        self.inner.lock().unwrap().settings.enabled
    }

    fn status_of(inner: &Inner) -> Status {
        Status {
            settings: inner.settings.clone(),
            running: inner.running.is_some(),
            url: format!("http://127.0.0.1:{}{}", inner.settings.port, MCP_PATH),
            error: inner.error.clone(),
        }
    }

    pub fn status(&self) -> Status {
        Self::status_of(&self.inner.lock().unwrap())
    }

    /// Stops the server, and starts it again with the current settings if it is on.
    fn restart(&self, inner: &mut Inner) {
        if let Some(running) = inner.running.take() {
            running.shut_down();
        }
        inner.error = None;
        if !inner.settings.enabled {
            return;
        }
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, inner.settings.port));
        let listener = match TcpListener::bind(addr) {
            Ok(listener) => listener,
            Err(e) => {
                inner.error = Some(if e.kind() == std::io::ErrorKind::AddrInUse {
                    format!(
                        "Port {} is in use (another ViaLink, or another program). Pick another port.",
                        inner.settings.port
                    )
                } else {
                    format!("Could not listen on {addr}: {e}")
                });
                return;
            }
        };
        if let Err(e) = listener.set_nonblocking(true) {
            inner.error = Some(format!("Could not start the server: {e}"));
            return;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let config = Arc::new(Config {
            port: inner.settings.port,
            token: inner.settings.token.clone(),
        });
        let shared = self.shared.clone();
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name("vialink-mcp".into())
            .spawn(move || accept_loop(listener, stopping, config, shared));
        match thread {
            Ok(thread) => {
                inner.running = Some(Running {
                    stop,
                    thread: Some(thread),
                })
            }
            Err(e) => inner.error = Some(format!("Could not start the server: {e}")),
        }
    }

    /// Applies new settings: saves them, restarts the server and tells the page.
    pub fn apply(&self, app: &AppHandle, settings: Settings) -> Result<Status, String> {
        if settings.enabled && settings.port == 0 {
            return Err("Pick a port from 1 to 65535.".into());
        }
        if settings
            .token
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        {
            return Err("The token can't contain spaces.".into());
        }
        if !settings.enabled {
            // The page stops listening when it turns the server off; it says so again on its next start.
            self.shared.ready.store(false, Ordering::SeqCst);
        }
        let status = {
            let mut inner = self.inner.lock().unwrap();
            let changed = inner.settings != settings;
            inner.settings = settings;
            if changed || (inner.settings.enabled && inner.running.is_none()) {
                self.restart(&mut inner);
            }
            Self::status_of(&inner)
        };
        let saved = save_settings(app, &status.settings);
        let _ = app.emit(STATUS_EVENT, status.clone());
        saved.map(|_| status)
    }
}

struct Config {
    port: u16,
    token: String,
}

fn accept_loop(
    listener: TcpListener,
    stop: Arc<AtomicBool>,
    config: Arc<Config>,
    shared: Arc<Shared>,
) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                let config = config.clone();
                let shared = shared.clone();
                let _ = std::thread::Builder::new()
                    .name("vialink-mcp-conn".into())
                    .spawn(move || serve(stream, &config, &shared));
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(ACCEPT_POLL),
            Err(_) => std::thread::sleep(ACCEPT_POLL),
        }
    }
}

struct Request {
    method: String,
    target: String,
    /// Names in lower case.
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct Reply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: String,
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        411 => "Length Required",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Internal Server Error",
    }
}

/// A JSON-RPC error with no id, as http.ts's jsonError.
fn json_error(status: u16, message: &str) -> Reply {
    json_error_for(status, serde_json::Value::Null, message)
}

fn json_error_for(status: u16, id: serde_json::Value, message: &str) -> Reply {
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32000, "message": message },
    });
    Reply {
        status,
        headers: vec![("Content-Type", "application/json".into())],
        body: body.to_string(),
    }
}

fn serve(stream: TcpStream, config: &Config, shared: &Shared) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let reply = match read_request(&stream) {
        Ok(request) => handle(request, config, shared),
        Err(reply) => reply,
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        reply.status,
        reason(reply.status),
        reply.body.len()
    );
    for (name, value) in &reply.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let mut out = &stream;
    let _ = out.write_all(head.as_bytes());
    let _ = out.write_all(reply.body.as_bytes());
    let _ = out.flush();
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

fn read_line_limited(reader: &mut impl BufRead) -> Result<String, Reply> {
    let mut line = String::new();
    match reader.read_line(&mut line) {
        Ok(0) => Err(json_error(400, "Incomplete request")),
        Ok(_) => Ok(line.trim_end_matches(['\r', '\n']).to_string()),
        Err(_) => Err(json_error(400, "Bad request")),
    }
}

fn read_request(stream: &TcpStream) -> Result<Request, Reply> {
    // The head is read through a limit, so a client can't send endless headers.
    let mut reader = BufReader::new(Read::take(stream, MAX_HEAD));
    let request_line = read_line_limited(&mut reader)?;
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target)) = (parts.next(), parts.next()) else {
        return Err(json_error(400, "Bad request line"));
    };
    let (method, target) = (method.to_string(), target.to_string());
    let mut headers = HashMap::new();
    loop {
        let line = read_line_limited(&mut reader)?;
        if line.is_empty() {
            break;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(json_error(400, "Bad header"));
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_string();
        // Repeated headers are joined, as Node does (src/mcp/devserver.ts).
        headers
            .entry(name)
            .and_modify(|v: &mut String| {
                v.push_str(", ");
                v.push_str(&value);
            })
            .or_insert(value);
    }
    // curl and others wait for this before sending a larger body.
    if headers
        .get("expect")
        .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
    {
        let mut out = stream;
        let _ = out.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    // Room for the body (and chunk sizes); the checks below hold it to MAX_BODY.
    reader.get_mut().set_limit(MAX_BODY as u64 + 64 * 1024);
    let mut body = Vec::new();
    let chunked = headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    if chunked {
        loop {
            let size_line = read_line_limited(&mut reader)?;
            let size_hex = size_line.split(';').next().unwrap_or("").trim();
            let size = usize::from_str_radix(size_hex, 16)
                .map_err(|_| json_error(400, "Bad chunk size"))?;
            if size == 0 {
                // Trailers, up to the empty line.
                while !read_line_limited(&mut reader)?.is_empty() {}
                break;
            }
            if body.len() + size > MAX_BODY {
                return Err(json_error(413, "Request too large"));
            }
            let start = body.len();
            body.resize(start + size, 0);
            reader
                .read_exact(&mut body[start..])
                .map_err(|_| json_error(400, "Incomplete body"))?;
            read_line_limited(&mut reader)?; // the CRLF after the chunk
        }
    } else if let Some(length) = headers.get("content-length") {
        let length: usize = length
            .trim()
            .parse()
            .map_err(|_| json_error(400, "Bad Content-Length"))?;
        if length > MAX_BODY {
            return Err(json_error(413, "Request too large"));
        }
        body.resize(length, 0);
        reader
            .read_exact(&mut body)
            .map_err(|_| json_error(400, "Incomplete body"))?;
    } else if method == "POST" {
        return Err(json_error(411, "Content-Length required"));
    }
    Ok(Request {
        method,
        target,
        headers,
        body,
    })
}

const LOOPBACK_HOSTS: [&str; 3] = ["127.0.0.1", "localhost", "[::1]"];

fn host_allowed(host: Option<&String>, port: u16) -> bool {
    let Some(host) = host else { return false };
    let host = host.trim().to_ascii_lowercase();
    LOOPBACK_HOSTS
        .iter()
        .any(|name| host == *name || host == format!("{name}:{port}"))
}

fn origin_allowed(origin: Option<&String>, port: u16) -> bool {
    let Some(origin) = origin else { return true };
    let origin = origin.trim().to_ascii_lowercase();
    origin == format!("http://127.0.0.1:{port}") || origin == format!("http://localhost:{port}")
}

/// Compares in time independent of where the strings differ.
fn same_secret(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= usize::from(x ^ y);
    }
    diff == 0
}

/// src/mcp/http.ts checkRequest, then the page's answer.
fn handle(request: Request, config: &Config, shared: &Shared) -> Reply {
    let path = request.target.split('?').next().unwrap_or("");
    if path != MCP_PATH && path != format!("{MCP_PATH}/") {
        return json_error(404, "Not found; the MCP endpoint is /mcp");
    }
    if !host_allowed(request.headers.get("host"), config.port) {
        return json_error(403, "Forbidden host");
    }
    if !origin_allowed(request.headers.get("origin"), config.port) {
        return json_error(403, "Forbidden origin");
    }
    if !config.token.is_empty() {
        let auth = request
            .headers
            .get("authorization")
            .map(|s| s.trim())
            .unwrap_or("");
        let given = auth
            .split_once(char::is_whitespace)
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, token)| token.trim());
        if !given.is_some_and(|token| same_secret(token, &config.token)) {
            let mut reply = json_error(
                401,
                "Missing or wrong bearer token (see the MCP server extension's settings in ViaLink)",
            );
            reply
                .headers
                .push(("WWW-Authenticate", "Bearer realm=\"ViaLink\"".into()));
            return reply;
        }
    }
    if request.method != "POST" {
        let mut reply = json_error(405, "Method not allowed; POST JSON-RPC messages");
        reply.headers.push(("Allow", "POST".into()));
        return reply;
    }
    if let Some(kind) = request.headers.get("content-type") {
        if !kind
            .trim()
            .to_ascii_lowercase()
            .starts_with("application/json")
        {
            return json_error(415, "Content-Type must be application/json");
        }
    }
    let Ok(body) = String::from_utf8(request.body) else {
        return json_error(400, "The body must be UTF-8 JSON");
    };
    let id = serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|v| v.get("id").cloned())
        .unwrap_or(serde_json::Value::Null);
    if !shared.ready.load(Ordering::SeqCst) {
        return json_error_for(503, id, "ViaLink is still starting; try again in a moment.");
    }
    match ask_page(shared, body) {
        Ok(Some(answer)) => Reply {
            status: 200,
            headers: vec![("Content-Type", "application/json".into())],
            body: answer,
        },
        Ok(None) => Reply {
            status: 202,
            headers: Vec::new(),
            body: String::new(),
        },
        Err(Some(message)) => json_error_for(504, id, &message),
        Err(None) => json_error_for(500, id, "ViaLink's window closed."),
    }
}

/// Hands a message to the page and waits for its answer (None: no answer needed).
fn ask_page(shared: &Shared, body: String) -> Result<Option<String>, Option<String>> {
    let id = shared.next_id.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = channel();
    shared.pending.lock().unwrap().insert(id, tx);
    if shared
        .app
        .emit(REQUEST_EVENT, RequestPayload { id, body })
        .is_err()
    {
        shared.pending.lock().unwrap().remove(&id);
        return Err(None);
    }
    match rx.recv_timeout(REPLY_TIMEOUT) {
        Ok(answer) => Ok(answer),
        Err(RecvTimeoutError::Timeout) => {
            shared.pending.lock().unwrap().remove(&id);
            Err(Some(format!(
                "ViaLink did not answer within {} s.",
                REPLY_TIMEOUT.as_secs()
            )))
        }
        Err(RecvTimeoutError::Disconnected) => Err(None),
    }
}

// ── Commands ──

#[tauri::command]
pub fn mcp_status(state: State<'_, McpState>) -> Status {
    state.status()
}

#[tauri::command]
pub fn mcp_set_settings(
    app: AppHandle,
    state: State<'_, McpState>,
    settings: Settings,
) -> Result<Status, String> {
    state.apply(&app, settings)
}

/// The page listens for `mcp-request` events from now on.
#[tauri::command]
pub fn mcp_bridge_ready(state: State<'_, McpState>) {
    state.shared.ready.store(true, Ordering::SeqCst);
}

/// The page's answer to request `id` (None: it needed no answer).
#[tauri::command]
pub fn mcp_respond(state: State<'_, McpState>, id: u64, body: Option<String>) {
    if let Some(tx) = state.shared.pending.lock().unwrap().remove(&id) {
        let _ = tx.send(body);
    }
}

#[derive(Debug, Serialize)]
pub struct SavedLayout {
    vil: String,
    vialink: String,
}

fn write_pair(vil_path: &Path, vil: &str, vialink: &str) -> Result<SavedLayout, String> {
    let vialink_path = vil_path.with_extension("vialink");
    std::fs::write(vil_path, vil).map_err(|e| format!("{}: {e}", vil_path.display()))?;
    std::fs::write(&vialink_path, vialink)
        .map_err(|e| format!("{}: {e}", vialink_path.display()))?;
    Ok(SavedLayout {
        vil: vil_path.display().to_string(),
        vialink: vialink_path.display().to_string(),
    })
}

/// `~/x` and absolute paths; relative paths are refused (the app has no useful working folder).
fn user_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let path = path.trim();
    let expanded = if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
        let home = app.path().home_dir().map_err(|e| e.to_string())?;
        home.join(path[1..].trim_start_matches(['/', '\\']))
    } else {
        PathBuf::from(path)
    };
    if !expanded.is_absolute() {
        return Err(format!("Give an absolute path (or ~/…), not {path}"));
    }
    Ok(expanded)
}

fn has_extension(path: &Path, allowed: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| allowed.iter().any(|a| e.eq_ignore_ascii_case(a)))
}

/// Saves a layout under the app's data folder: mcp/backups or mcp/exports.
#[tauri::command]
pub fn mcp_save_layout(
    app: AppHandle,
    folder: String,
    base: String,
    vil: String,
    vialink: String,
) -> Result<SavedLayout, String> {
    if folder != "backups" && folder != "exports" {
        return Err(format!("unknown folder {folder}"));
    }
    let safe = !base.is_empty()
        && !base.starts_with('.')
        && base
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !safe {
        return Err(format!("bad file name {base}"));
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("mcp")
        .join(&folder);
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    write_pair(&dir.join(format!("{base}.vil")), &vil, &vialink)
}

/// Saves a picture of a layer (get_layer_image) as <app data>/mcp/exports/<base>.svg.
#[tauri::command]
pub fn mcp_save_image(app: AppHandle, base: String, svg: String) -> Result<String, String> {
    let safe = !base.is_empty()
        && !base.starts_with('.')
        && base
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !safe {
        return Err(format!("bad file name {base}"));
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("mcp")
        .join("exports");
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let path = dir.join(format!("{base}.svg"));
    std::fs::write(&path, svg).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

/// Saves a layout where the user asked: a .vil path, with the .vialink next to it.
#[tauri::command]
pub fn mcp_write_layout(
    app: AppHandle,
    path: String,
    vil: String,
    vialink: String,
) -> Result<SavedLayout, String> {
    let path = user_path(&app, &path)?;
    if !has_extension(&path, &["vil"]) {
        return Err("The path must end in .vil".into());
    }
    if !path.parent().is_some_and(|p| p.is_dir()) {
        return Err(format!("{} has no folder to go in", path.display()));
    }
    write_pair(&path, &vil, &vialink)
}

#[derive(Debug, Serialize)]
pub struct ReadLayout {
    text: String,
    name: String,
}

/// Reads a .vil or .vialink file (or a .json one: definitions saved as such).
#[tauri::command]
pub fn mcp_read_layout(app: AppHandle, path: String) -> Result<ReadLayout, String> {
    let path = user_path(&app, &path)?;
    if !has_extension(&path, &["vil", "vialink", "json"]) {
        return Err("Only .vil and .vialink files can be loaded".into());
    }
    let size = std::fs::metadata(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?
        .len();
    if size > MAX_BODY as u64 {
        return Err(format!("{} is too large for a layout file", path.display()));
    }
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(ReadLayout { text, name })
}

/// Where backups go, for the tools' descriptions and the settings dialog.
#[tauri::command]
pub fn mcp_data_folder(app: AppHandle) -> Result<String, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("mcp")
        .display()
        .to_string())
}

/// The stdio bridge for AI apps that only start commands (plugin/vialink/bridge/).
const BRIDGE_SCRIPT: &str = include_str!("../../plugin/vialink/bridge/vialink-mcp-bridge.mjs");

/// Puts the stdio bridge in the app's data folder (mcp/) and returns its path,
/// for the settings dialog's connection snippets. Rewritten when it changed.
#[tauri::command]
pub fn mcp_bridge_script(app: AppHandle) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("mcp");
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let path = dir.join("vialink-mcp-bridge.mjs");
    if std::fs::read_to_string(&path).ok().as_deref() != Some(BRIDGE_SCRIPT) {
        std::fs::write(&path, BRIDGE_SCRIPT).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts() {
        let h = |s: &str| Some(s.to_string());
        assert!(host_allowed(h("127.0.0.1:8425").as_ref(), 8425));
        assert!(host_allowed(h("localhost").as_ref(), 8425));
        assert!(host_allowed(h("[::1]:8425").as_ref(), 8425));
        assert!(!host_allowed(h("evil.example:8425").as_ref(), 8425));
        assert!(!host_allowed(h("127.0.0.1:9").as_ref(), 8425));
        assert!(!host_allowed(None, 8425));
    }

    #[test]
    fn origins() {
        let o = |s: &str| Some(s.to_string());
        assert!(origin_allowed(None, 8425));
        assert!(origin_allowed(o("http://localhost:8425").as_ref(), 8425));
        assert!(!origin_allowed(o("https://example.com").as_ref(), 8425));
        assert!(!origin_allowed(o("null").as_ref(), 8425));
    }

    #[test]
    fn secrets() {
        assert!(same_secret("abc", "abc"));
        assert!(!same_secret("abc", "abd"));
        assert!(!same_secret("abc", "abcd"));
        assert!(!same_secret("", "a"));
    }
}
