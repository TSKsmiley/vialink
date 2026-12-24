// SPDX-License-Identifier: GPL-2.0-or-later
// ViaLink's MCP endpoint in Node, on the demo keyboard: the same tools,
// JSON-RPC (protocol.ts) and HTTP rules (http.ts) as the desktop app's
// server, without the app. For the smoke test (scripts/mcp_smoke.mjs) and
// for trying an MCP client without a keyboard or a Rust toolchain:
//
//   pnpm mcp:dev [--port 8425] [--token <secret>] [--locked] [--data-dir <dir>]
//
// It serves only the simulated KLOR (demo.ts); real keyboards go through the
// desktop app, which owns the device (src-tauri/src/mcp.rs).

import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DemoHost } from "./demoHost.ts";
import { DEFAULT_PORT, MAX_BODY, checkRequest, replyFor, type HttpReply } from "./http.ts";
import { extensionSkill } from "./extensionSkill.ts";
import { Dispatcher, INSTRUCTIONS } from "./protocol.ts";
import { makeTools } from "./tools.ts";

function log(...parts: unknown[]): void {
  process.stderr.write(`[vialink-mcp-dev] ${parts.map(String).join(" ")}\n`);
}

function parseArgs(argv: string[]) {
  let port = DEFAULT_PORT;
  let token = "";
  let locked = false;
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (name: string) => (a === name ? argv[++i] : a.slice(name.length + 1));
    if (a === "--port" || a.startsWith("--port=")) port = Number(value("--port"));
    else if (a === "--token" || a.startsWith("--token=")) token = value("--token") ?? "";
    else if (a === "--data-dir" || a.startsWith("--data-dir=")) dataDir = value("--data-dir");
    else if (a === "--locked") locked = true;
    else if (a === "--help" || a === "-h") {
      process.stderr.write(
        "Usage: vialink-mcp-dev [--port 8425] [--token <secret>] [--locked] [--data-dir <dir>]\n",
      );
      process.exit(0);
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad --port ${port}`);
  return { port, token, locked, dataDir: dataDir ?? mkdtempSync(join(tmpdir(), "vialink-mcp-dev-")) };
}

const options = parseArgs(process.argv.slice(2));
const host = new DemoHost({ dataDir: options.dataDir, locked: options.locked });
const dispatcher = new Dispatcher(
  makeTools(host),
  { name: "vialink", version: "dev", instructions: INSTRUCTIONS, skills: [extensionSkill] },
  log,
);

const server = createServer((req, res) => {
  const send = (reply: HttpReply) => {
    res.writeHead(reply.status, { ...reply.headers, connection: "close" });
    res.end(reply.body);
  };
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers))
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  // The port the client sees, for the Host and Origin checks (with --port 0, the one picked).
  const port = (server.address() as { port: number }).port;
  const refused = checkRequest(
    { method: req.method ?? "", target: req.url ?? "", headers },
    { port, token: options.token },
  );
  if (refused) {
    req.resume();
    return send(refused);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  });
  req.on("end", () => {
    if (size > MAX_BODY) return send({ status: 413, headers: {}, body: "" });
    void dispatcher
      .handle(Buffer.concat(chunks).toString("utf8"))
      .then((response) => send(replyFor(response)));
  });
});

server.listen(options.port, "127.0.0.1", () => {
  const { port } = server.address() as { port: number };
  log(`demo keyboard on http://127.0.0.1:${port}/mcp; data in ${options.dataDir}`);
  // The smoke test reads this line to learn the port.
  process.stdout.write(
    `${JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, dataDir: options.dataDir })}\n`,
  );
});

const stop = () => server.close(() => void host.close().finally(() => process.exit(0)));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
