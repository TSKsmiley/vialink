// SPDX-License-Identifier: GPL-2.0-or-later
// A minimal Model Context Protocol server over stdio, with no dependencies:
// newline-delimited JSON-RPC 2.0 on stdin/stdout (MCP "stdio" transport).
// It answers initialize (echoing the client's protocol version), ping,
// tools/list and tools/call, and ignores notifications. Logs go to stderr,
// never stdout, which carries only protocol messages.

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
  run(args: Record<string, unknown>): Promise<ToolResult | string | object>;
}

/** An error meant for the model: its message is the tool's answer (isError). */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const LATEST_PROTOCOL = "2025-06-18";

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

export function log(...parts: unknown[]): void {
  process.stderr.write(`[vialink-mcp] ${parts.map(String).join(" ")}\n`);
}

function toResult(value: ToolResult | string | object): ToolResult {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if ("content" in value && Array.isArray((value as ToolResult).content)) return value as ToolResult;
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Handles one parsed message; resolves with the response, or null for a notification. */
export async function handleMessage(
  msg: JsonRpcRequest,
  tools: readonly Tool[],
  info: ServerInfo,
): Promise<object | null> {
  const isRequest = msg.id !== undefined && msg.id !== null;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code, message },
  });
  if (!isRequest) return null; // notifications (initialized, cancelled, …) need no answer

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: typeof asked === "string" ? asked : LATEST_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: info.name, version: info.version },
        ...(info.instructions ? { instructions: info.instructions } : {}),
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.annotations ? { annotations: t.annotations } : {}),
        })),
      });
    case "tools/call": {
      const name = msg.params?.name;
      const tool = tools.find((t) => t.name === name);
      if (!tool) return error(-32602, `Unknown tool: ${String(name)}`);
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return reply(toResult(await tool.run(args)));
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (!(err instanceof ToolError)) log(`${tool.name} failed:`, err instanceof Error ? err.stack : text);
        return reply({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return error(-32601, `Method not found: ${msg.method}`);
  }
}

/** Reads requests from stdin and writes responses to stdout until stdin closes. */
export function serveStdio(tools: readonly Tool[], info: ServerInfo, onClose: () => void): void {
  let pending = "";
  // Requests run one at a time, in order: device writes must not interleave.
  let chain: Promise<void> = Promise.resolve();
  const send = (obj: object) => process.stdout.write(JSON.stringify(obj) + "\n");

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    pending += chunk;
    let nl: number;
    while ((nl = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      if (!line) continue;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(line) as JsonRpcRequest;
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      if (Array.isArray(msg)) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches are not supported" } });
        continue;
      }
      chain = chain.then(async () => {
        try {
          const response = await handleMessage(msg, tools, info);
          if (response) send(response);
        } catch (err) {
          log("internal error:", err instanceof Error ? err.stack : String(err));
          if (msg.id !== undefined && msg.id !== null) {
            send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err) } });
          }
        }
      });
    }
  });
  process.stdin.on("end", () => void chain.then(onClose));
}
