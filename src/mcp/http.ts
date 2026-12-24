// SPDX-License-Identifier: GPL-2.0-or-later
// The HTTP rules of ViaLink's MCP endpoint (Streamable HTTP, POST only, no
// SSE stream), environment-free. src-tauri/src/mcp.rs applies the same rules
// in the desktop app; the Node test server (devserver.ts) applies these, so
// the smoke test checks them. Keep the two in step.
//
// - Only /mcp (a trailing slash or a query string is fine). Anything else: 404.
// - Host must be 127.0.0.1, localhost or [::1], on the server's port (DNS
//   rebinding: a web page on another name that resolves to 127.0.0.1 is
//   refused), else 403.
// - An Origin header, when there is one, must be http://127.0.0.1:<port> or
//   http://localhost:<port>, else 403. Clients that are not browsers send none.
// - With a token set, `Authorization: Bearer <token>`, else 401.
// - POST carries one JSON-RPC message. GET (the optional SSE stream), DELETE
//   (ending a session; there are none) and the rest: 405, Allow: POST.
// - A request gets 200 with application/json; a notification or a response
//   gets 202 with no body.

export const MCP_PATH = "/mcp";
export const DEFAULT_PORT = 8425;
/** The largest request body accepted (a .vil sent as load_vil content fits easily). */
export const MAX_BODY = 8 * 1024 * 1024;

export interface HttpRequestHead {
  method: string;
  /** The request target, e.g. "/mcp" or "/mcp?x=1". */
  target: string;
  /** Header names in lower case. */
  headers: Record<string, string | undefined>;
}

export interface HttpReply {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

function jsonError(status: number, message: string, headers: Record<string, string> = {}): HttpReply {
  return {
    status,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }),
  };
}

/** Whether the Host header names this server on loopback. */
export function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.some((name) => h === name || h === `${name}:${port}`);
}

/** Whether an Origin header (if any) is this server itself. */
export function originAllowed(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  const o = origin.trim().toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}

/** Compares in time independent of where the strings differ. */
export function sameSecret(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    diff |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  }
  return diff === 0;
}

/**
 * Checks a request's head: resolves with the reply to send when it is
 * refused, or null when its body should go to the Dispatcher.
 */
export function checkRequest(
  req: HttpRequestHead,
  config: { port: number; token: string },
): HttpReply | null {
  const path = req.target.split("?")[0];
  if (path !== MCP_PATH && path !== `${MCP_PATH}/`)
    return jsonError(404, `Not found; the MCP endpoint is ${MCP_PATH}`);
  if (!hostAllowed(req.headers.host, config.port)) return jsonError(403, "Forbidden host");
  if (!originAllowed(req.headers.origin, config.port)) return jsonError(403, "Forbidden origin");
  if (config.token) {
    const auth = req.headers.authorization ?? "";
    const match = /^bearer\s+(.+)$/i.exec(auth.trim());
    if (!match || !sameSecret(match[1], config.token)) {
      return jsonError(
        401,
        "Missing or wrong bearer token (see the MCP server extension's settings in ViaLink)",
        {
          "www-authenticate": 'Bearer realm="ViaLink"',
        },
      );
    }
  }
  if (req.method !== "POST")
    return jsonError(405, "Method not allowed; POST JSON-RPC messages", { allow: "POST" });
  const type = req.headers["content-type"];
  if (type !== undefined && !/^application\/json\b/i.test(type.trim())) {
    return jsonError(415, "Content-Type must be application/json");
  }
  return null;
}

/** The reply to a message the Dispatcher answered (null: it needed no answer). */
export function replyFor(response: string | null): HttpReply {
  return response === null
    ? { status: 202, headers: {}, body: "" }
    : { status: 200, headers: { "content-type": "application/json" }, body: response };
}
