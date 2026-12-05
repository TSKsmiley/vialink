// SPDX-License-Identifier: GPL-2.0-or-later
// "AI apps" settings (desktop app only): the MCP server on or off, its port
// and optional bearer token, and connection snippets to copy for Claude Code,
// Claude desktop (through the stdio bridge) and other MCP clients. The
// server itself is src-tauri/src/mcp.rs; the tray menu switches it too, and
// this dialog follows (mcp-status event).

import { useEffect, useState } from "react";
import { errorMessage } from "../hooks.ts";
import {
  DEFAULT_MCP_PORT,
  getMcpStatus,
  mcpBridgeScript,
  onMcpStatus,
  setMcpSettings,
  type McpSettings,
  type McpStatus,
} from "./bridge.ts";
import { connectionSnippets, newToken } from "./snippets.ts";

interface Props {
  onClose: () => void;
}

export function McpSettingsDialog({ onClose }: Props) {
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const portNumber = Number(port);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1 && portNumber <= 65535;
  const tokenValid = !/\s/.test(token);

  const apply = async (next: Partial<McpSettings>) => {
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
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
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
    <div className="dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        className="dialog dialog-scroll wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mcp-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2 id="mcp-title">AI apps (MCP)</h2>
          <p className="hint">
            ViaLink can serve the Model Context Protocol on this computer, so AI apps (Claude, ChatGPT, local
            models, …) can read and change the keyboard open here. Their changes show up live and go into
            ViaLink's undo history; before the first one, ViaLink saves a .vil backup. It never unlocks the
            keyboard on its own. While the server is on, closing this window keeps ViaLink running in the
            tray.
          </p>
        </div>
        <div className="dialog-body flex flex-col gap-4">
          {!status && !error && <p className="hint">Loading…</p>}
          {status && settings && (
            <>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={settings.enabled}
                  disabled={saving}
                  onChange={(e) => void apply({ enabled: e.target.checked })}
                />
                <strong>Serve MCP on 127.0.0.1</strong>
              </label>
              <p className="hint" aria-live="polite">
                {status.running
                  ? `Running at ${status.url}. Only programs on this computer can reach it.`
                  : settings.enabled
                    ? "Not running."
                    : "Off."}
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
                  onClick={() => void apply({ port: portNumber, token })}
                >
                  Save
                </button>
              </div>
              <p className="hint">
                Default port {DEFAULT_MCP_PORT}. The server accepts requests to /mcp from this computer only,
                and refuses web pages (Host and Origin checks). A token keeps other programs and users on this
                computer out; after changing it, update the AI apps' settings.
              </p>
              <h3>Connect an AI app</h3>
              {snippets.map((s) => (
                <section key={s.id} className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <strong>{s.title}</strong>
                    <div className="flex-1" />
                    <button onClick={() => void copy(s.id, s.text)}>
                      {copied === s.id ? "Copied" : "Copy"}
                    </button>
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
        <div className="dialog-actions">
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
