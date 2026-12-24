// SPDX-License-Identifier: GPL-2.0-or-later
// The page's end of the desktop app's MCP server: src-tauri/src/mcp.rs
// serves HTTP and sends each JSON-RPC message here as an `mcp-request`
// event; the Dispatcher (src/mcp/protocol.ts) runs it against the tools
// (src/mcp/tools.ts) on the app's keyboard (appHost.ts), and `mcp_respond`
// takes the answer back to the HTTP request that is waiting for it.
// Settings and status: `mcp_status`, `mcp_set_settings` and the
// `mcp-status` event. The "MCP server for AI apps" extension
// (src/app/extensions/mcp-serverUi.tsx) turns the server on and off and
// draws its settings.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { extensionSkill } from "../../mcp/extensionSkill.ts";
import { Dispatcher, INSTRUCTIONS } from "../../mcp/protocol.ts";
import { makeTools } from "../../mcp/tools.ts";
import type { AppMcpHost } from "./appHost.ts";

export const DEFAULT_MCP_PORT = 8425;

export interface McpSettings {
  enabled: boolean;
  port: number;
  /** Empty: no token needed. */
  token: string;
}

export interface McpStatus {
  settings: McpSettings;
  running: boolean;
  url: string;
  error: string | null;
}

export const getMcpStatus = () => invoke<McpStatus>("mcp_status");
export const setMcpSettings = (settings: McpSettings) => invoke<McpStatus>("mcp_set_settings", { settings });
/** Turns the server on or off, keeping its port and token. */
export async function setMcpServerOn(on: boolean): Promise<McpStatus> {
  const { settings } = await getMcpStatus();
  return setMcpSettings({ ...settings, enabled: on });
}
/** Where the stdio bridge script was put (the app's data folder). */
export const mcpBridgeScript = () => invoke<string>("mcp_bridge_script");

/** Calls `cb` with each status the Rust side announces; returns an unsubscribe function. */
export function onMcpStatus(cb: (status: McpStatus) => void): () => void {
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void listen<McpStatus>("mcp-status", (event) => cb(event.payload))
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    })
    .catch((err: unknown) => log("no status events:", err));
  return () => {
    stopped = true;
    unlisten?.();
  };
}

const log = (...parts: unknown[]) => console.warn("[mcp]", ...parts);

/** Starts answering MCP requests with `host`'s keyboard; returns a function that stops it. */
export function startMcpBridge(host: AppMcpHost): () => void {
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void (async () => {
    host.dataFolder = await invoke<string>("mcp_data_folder").catch(() => host.dataFolder);
    const dispatcher = new Dispatcher(
      makeTools(host),
      { name: "vialink", version: __APP_VERSION__, instructions: INSTRUCTIONS, skills: [extensionSkill] },
      log,
    );
    const stop = await listen<{ id: number; body: string }>("mcp-request", (event) => {
      const { id, body } = event.payload;
      void dispatcher
        .handle(body)
        .catch((err: unknown) =>
          JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String(err) } }),
        )
        .then((answer) => invoke("mcp_respond", { id, body: answer }))
        .catch((err: unknown) => log("could not answer:", err));
    });
    if (stopped) return stop();
    unlisten = stop;
    await invoke("mcp_bridge_ready");
  })().catch((err: unknown) => log("could not start:", err));
  return () => {
    stopped = true;
    unlisten?.();
  };
}
