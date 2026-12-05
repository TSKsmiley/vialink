#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
// stdio ↔ HTTP bridge for ViaLink's MCP server, for AI apps that can only
// start an MCP server as a command (stdio). It forwards each JSON-RPC line
// from stdin to the server the ViaLink desktop app runs on 127.0.0.1 and
// writes the answers to stdout. Plain Node 18+, no dependencies.
//
//   node vialink-mcp-bridge.mjs [--url http://127.0.0.1:8425/mcp] [--token <token>]
//
// VIALINK_MCP_URL and VIALINK_MCP_TOKEN work too. Logs go to stderr.

const args = process.argv.slice(2);
function option(name) {
  const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  return args[i].includes("=") ? args[i].slice(name.length + 1) : args[i + 1];
}
if (args.includes("--help") || args.includes("-h")) {
  process.stderr.write("Usage: vialink-mcp-bridge [--url http://127.0.0.1:8425/mcp] [--token <token>]\n");
  process.exit(0);
}
const url = option("--url") ?? process.env.VIALINK_MCP_URL ?? "http://127.0.0.1:8425/mcp";
const token = option("--token") ?? process.env.VIALINK_MCP_TOKEN ?? "";
let sessionId = null;

const log = (text) => process.stderr.write(`[vialink-mcp-bridge] ${text}\n`);
const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

/** The JSON-RPC messages in a response body: JSON, or an SSE stream's data lines. */
function messagesIn(body, type) {
  if (!body.trim()) return [];
  if (/text\/event-stream/i.test(type ?? "")) {
    return body
      .split(/\r?\n\r?\n/)
      .map((event) =>
        event
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n"),
      )
      .filter(Boolean)
      .map((data) => JSON.parse(data));
  }
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function forward(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const id = msg && typeof msg === "object" && !Array.isArray(msg) ? msg.id : undefined;
  const fail = (message) => {
    if (id !== undefined && id !== null) send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
    else log(message);
  };
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: line,
    });
  } catch (err) {
    return fail(
      `Cannot reach ViaLink at ${url} (${err?.cause?.code ?? err?.message ?? err}). ` +
        "Start the ViaLink desktop app and turn on its MCP server (AI apps settings, or the tray menu).",
    );
  }
  sessionId = res.headers.get("mcp-session-id") ?? sessionId;
  const body = await res.text();
  if (res.status === 202) return;
  let messages;
  try {
    messages = messagesIn(body, res.headers.get("content-type"));
  } catch {
    return fail(`ViaLink answered HTTP ${res.status} with something that is not JSON-RPC.`);
  }
  if (messages.length === 0 && !res.ok) return fail(`ViaLink answered HTTP ${res.status}.`);
  for (const m of messages) {
    // Errors the server sends without the request's id (401, 403, …) still belong to it.
    send(m && m.error && (m.id === null || m.id === undefined) && id !== undefined ? { ...m, id } : m);
  }
}

// One message at a time, in order, as a stdio server would answer them.
let chain = Promise.resolve();
let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pending += chunk;
  let nl;
  while ((nl = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (line) chain = chain.then(() => forward(line)).catch((err) => log(String(err?.stack ?? err)));
  }
});
process.stdin.on("end", () => void chain.then(() => process.exit(0)));
