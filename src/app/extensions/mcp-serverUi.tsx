// SPDX-License-Identifier: GPL-2.0-or-later
// UI part of the "MCP server for AI apps" extension (core/extensions/mcp-server.ts),
// an app-level extension (appLevel.tsx) of the desktop app:
// - run: while it is switched on, the page answers MCP requests (the bridge,
//   src/app/mcp/bridge.ts, with the tools on the open keyboard, appHost.ts)
//   and src-tauri/src/mcp.rs serves them on 127.0.0.1; switched off, both stop.
// - settings: the port, an optional bearer token, and what to paste into each
//   AI app (Claude Code, Claude desktop through the stdio bridge, others).
// The view uses the MCP plumbing in src/app/mcp/ for the server's status and
// settings; it never gets the Keyboard.

import { useEffect, useState } from "react";
import { MCP_SERVER_EXTENSION_ID } from "../../core/extensions/mcp-server.api.ts";
import { errorMessage } from "../hooks.ts";
import { appMcpHost } from "../mcp/appHost.ts";
import {
  DEFAULT_MCP_PORT,
  getMcpStatus,
  mcpBridgeScript,
  onMcpStatus,
  setMcpServerOn,
  setMcpSettings,
  startMcpBridge,
  type McpSettings,
  type McpStatus,
} from "../mcp/bridge.ts";
import { connectionSnippets, newToken } from "../mcp/snippets.ts";
import type { AppLevelContext, AppLevelUi, AppLevelViewProps } from "./appLevel.tsx";

function run(ctx: AppLevelContext): () => void {
  const stopBridge = startMcpBridge(appMcpHost);
  let stopped = false;
  void setMcpServerOn(true).then(
    (status) => {
      if (!stopped && status.error) ctx.notify.error(`MCP server: ${status.error}`);
    },
    (err: unknown) => ctx.notify.error(`MCP server: ${errorMessage(err)}`),
  );
  return () => {
    stopped = true;
    stopBridge();
    void setMcpServerOn(false).catch((err: unknown) => ctx.notify.error(`MCP server: ${errorMessage(err)}`));
  };
}

function McpServerSettings({ ctx }: AppLevelViewProps) {
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [port, setPort] = useState("");
  const [token, setToken] = useState("");
  const [bridge, setBridge] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    const show = (s: McpStatus) => {
      setStatus(s);
      setPort(String(s.settings.port));
      setToken(s.settings.token);
    };
    getMcpStatus().then(show, (err: unknown) => setError(errorMessage(err)));
    mcpBridgeScript().then(setBridge, () => setBridge(null));
    return onMcpStatus(show);
  }, []);

  const portNumber = Number(port);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
  const tokenValid = !/\s/.test(token);

  const save = async (next: Partial<McpSettings>) => {
    if (!status) return;
    setSaving(true);
    setError(null);
    try {
      setStatus(await setMcpSettings({ ...status.settings, ...next }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      ctx.schedule.once(1500, () => setCopied((c) => (c === id ? null : c)), { name: "copied" });
    } catch {
      // No clipboard access: select the text so Ctrl+C copies it.
      const area = document.getElementById(`mcp-snippet-${id}`) as HTMLTextAreaElement | null;
      area?.select();
    }
  };

  const settings = status?.settings;
  const dirty = !!settings && (port !== String(settings.port) || token !== settings.token);
  // Snippets show what is saved, so they match the running server.
  const url = status?.url ?? `http://127.0.0.1:${DEFAULT_MCP_PORT}/mcp`;
  const snippets = connectionSnippets(url, settings?.token ?? "", bridge);

  return (
    <div className="flex flex-col gap-4">
      <p className="hint">
        AI apps on this computer (Claude, ChatGPT, local models, …) can read and change the keyboard open
        here. Their changes show up live and go into ViaLink's undo history; before the first one, ViaLink
        saves a .vil backup. It never unlocks the keyboard on its own. While the server is on, closing the
        window keeps ViaLink running in the tray.
      </p>
      {!status && !error && <p className="hint">Loading…</p>}
      {status && settings && (
        <>
          <p className="hint" aria-live="polite">
            {status.running
              ? `Running at ${status.url}. Only programs on this computer can reach it.`
              : "Off. Turn on “MCP server for AI apps” in Extensions to start it."}
          </p>
          {status.error && (
            <p className="hint text-kumo-danger" role="alert">
              {status.error}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              Port
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-28"
                aria-invalid={!portValid}
              />
            </label>
            <label className="flex min-w-64 flex-1 flex-col gap-1">
              Token (optional; AI apps send it as Authorization: Bearer …)
              <input
                type="text"
                value={token}
                spellCheck={false}
                autoComplete="off"
                placeholder="No token"
                onChange={(e) => setToken(e.target.value.trim())}
                className="font-mono"
                aria-invalid={!tokenValid}
              />
            </label>
            <button onClick={() => setToken(newToken())}>New token</button>
            {token && <button onClick={() => setToken("")}>No token</button>}
            <button
              className="primary"
              disabled={!dirty || !portValid || !tokenValid || saving}
              onClick={() => void save({ port: portNumber, token })}
            >
              Save
            </button>
          </div>
          <p className="hint">
            Default port {DEFAULT_MCP_PORT}. The server accepts requests to /mcp from this computer only, and
            refuses web pages (Host and Origin checks). A token keeps other programs and users on this
            computer out; after changing it, update the AI apps' settings.
          </p>
          <h3>Connect an AI app</h3>
          {snippets.map((s) => (
            <section key={s.id} className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <strong>{s.title}</strong>
                <div className="flex-1" />
                <button onClick={() => void copy(s.id, s.text)}>{copied === s.id ? "Copied" : "Copy"}</button>
              </div>
              <p className="hint">{s.hint}</p>
              <textarea
                id={`mcp-snippet-${s.id}`}
                readOnly
                value={s.text}
                rows={Math.min(10, s.text.split("\n").length)}
                className="w-full resize-none font-mono text-[13px]"
                onFocus={(e) => e.currentTarget.select()}
              />
            </section>
          ))}
        </>
      )}
      {error && (
        <p className="hint text-kumo-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export const mcpServerUi: AppLevelUi = {
  id: MCP_SERVER_EXTENSION_ID,
  run,
  settings: { Component: McpServerSettings },
};
