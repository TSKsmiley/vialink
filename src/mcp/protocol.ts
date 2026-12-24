// SPDX-License-Identifier: GPL-2.0-or-later
// The Model Context Protocol's JSON-RPC layer, with no dependencies and no
// environment of its own (no Node, no DOM), so the desktop app's webview and
// the Node test server run the same code. It answers initialize (echoing the
// client's protocol version), ping, tools/list and tools/call, and serves
// skills and their files (skills.ts) when the server has any; notifications
// and the client's own responses need no answer.
//
// The transport is the caller's: in the desktop app, src-tauri/src/mcp.rs
// serves Streamable HTTP on 127.0.0.1 and hands each POSTed message to the
// page (src/app/mcp/bridge.ts), which answers it with a Dispatcher.

import { handleSkills, InvalidParamsError, SKILLS_EXTENSION, type Skill } from "./skills.ts";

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

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const LATEST_PROTOCOL = "2025-06-18";

export interface ServerInfo {
  name: string;
  version: string;
  instructions?: string;
  /** Skills offered to clients that support them (skills.ts). */
  skills?: readonly Skill[];
}

export type Logger = (...parts: unknown[]) => void;

/** What the server tells the model about itself (initialize's `instructions`). */
export const INSTRUCTIONS = `Reads and changes the user's Vial keyboard (keymap, layers, tap dance, combos, macros, layer names, .vil files) through the ViaLink app, on the keyboard open in ViaLink. Changes show up live in ViaLink's window and go into its undo history.
- Start with list_keyboards, then get_keymap or get_layer before proposing changes.
- Only write when the user asked for the change. Batch several key changes into one set_keys call.
- Keycodes are QMK expressions (KC_A, LCTL(KC_C), LT(1, KC_SPC), MO(2), TD(0), M1).
- Before the first write ViaLink saves a .vil backup and reports its path; tell the user.
- If a write says the keyboard is locked, tell the user which keys to hold, and only call unlock once they agree.
- undo_last reverts the last change in ViaLink's undo history.
- To make, change or debug the user's own ViaLink extension (plugin), use the make-vialink-extension skill, or call get_extension_guide if you can't load skills.`;

function toResult(value: ToolResult | string | object): ToolResult {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if ("content" in value && Array.isArray((value as ToolResult).content)) return value as ToolResult;
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Handles one parsed message; resolves with the response, or null when it needs none. */
export async function handleMessage(
  msg: JsonRpcMessage,
  tools: readonly Tool[],
  info: ServerInfo,
  log: Logger = () => undefined,
): Promise<object | null> {
  const isRequest = msg.id !== undefined && msg.id !== null && typeof msg.method === "string";
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code, message },
  });
  // Notifications (initialized, cancelled, …) and the client's responses need no answer.
  if (!isRequest) return null;

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: typeof asked === "string" ? asked : LATEST_PROTOCOL,
        capabilities: {
          tools: {},
          ...(info.skills ? { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } } : {}),
        },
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
    default: {
      if (info.skills) {
        try {
          const result = await handleSkills(info.skills, msg.method, msg.params);
          if (result) return reply(result);
        } catch (err) {
          if (err instanceof InvalidParamsError) return error(-32602, err.message);
          throw err;
        }
      }
      return error(-32601, `Method not found: ${msg.method}`);
    }
  }
}

/**
 * Answers JSON-RPC messages given as text, one at a time and in order (device
 * writes must not interleave), whichever client they come from.
 */
export class Dispatcher {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly tools: readonly Tool[];
  private readonly info: ServerInfo;
  private readonly log: Logger;

  constructor(tools: readonly Tool[], info: ServerInfo, log: Logger = () => undefined) {
    this.tools = tools;
    this.info = info;
    this.log = log;
  }

  /** Resolves with the response's text, or null when the message needs no answer (HTTP 202). */
  handle(text: string): Promise<string | null> {
    const run = this.chain.then(() => this.answer(text));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async answer(text: string): Promise<string | null> {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (Array.isArray(msg)) {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Batches are not supported" },
      });
    }
    if (typeof msg !== "object" || msg === null) {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid request" },
      });
    }
    const request = msg as JsonRpcMessage;
    try {
      const response = await handleMessage(request, this.tools, this.info, this.log);
      return response ? JSON.stringify(response) : null;
    } catch (err) {
      this.log("internal error:", err instanceof Error ? err.stack : String(err));
      if (request.id === undefined || request.id === null) return null;
      return JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32603, message: String(err) },
      });
    }
  }
}
