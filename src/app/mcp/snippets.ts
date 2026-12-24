// SPDX-License-Identifier: GPL-2.0-or-later
// The connection snippets the MCP server extension's settings show
// (src/app/extensions/mcp-serverUi.tsx), and its token generator.

/** A random token: 32 hex digits from the system's random source. */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Quotes for a POSIX shell when needed. */
function shellArg(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface Snippet {
  id: string;
  title: string;
  hint: string;
  text: string;
}

/** What to paste into each kind of client, for this URL, token and bridge script. */
export function connectionSnippets(url: string, token: string, bridge: string | null): Snippet[] {
  const bridgePath = bridge ?? "/path/to/vialink-mcp-bridge.mjs";
  const bridgeArgs = [bridgePath, "--url", url, ...(token ? ["--token", token] : [])];
  const header = token ? { Authorization: `Bearer ${token}` } : undefined;
  return [
    {
      id: "claude-code",
      title: "Claude Code",
      hint: "Run in a terminal. Or install the ViaLink plugin (plugin/vialink/), which connects to this server.",
      text:
        `claude mcp add --transport http vialink ${url}` +
        (token ? ` --header ${shellArg(`Authorization: Bearer ${token}`)}` : ""),
    },
    {
      id: "claude-desktop",
      title: "Claude desktop",
      hint: "In claude_desktop_config.json (Settings → Developer → Edit Config), then restart Claude. Needs Node.js 18+; the bridge forwards to this server.",
      text: JSON.stringify({ mcpServers: { vialink: { command: "node", args: bridgeArgs } } }, null, 2),
    },
    {
      id: "http",
      title: "Other MCP clients (Streamable HTTP)",
      hint: "For clients that take a URL: the endpoint, POST only (no SSE stream).",
      text: JSON.stringify(
        { mcpServers: { vialink: { type: "http", url, ...(header ? { headers: header } : {}) } } },
        null,
        2,
      ),
    },
    {
      id: "stdio",
      title: "Other MCP clients (stdio only)",
      hint: "For clients that can only start a command: the bridge, with Node.js 18+.",
      text: ["node", ...bridgeArgs].map(shellArg).join(" "),
    },
  ];
}
