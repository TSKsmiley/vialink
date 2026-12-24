// SPDX-License-Identifier: GPL-2.0-or-later
// The desktop app's MCP server for AI apps, as an extension: its switch in
// the Extensions dialog starts and stops the server. ViaLink-only; vial-gui
// has no counterpart.
//
// Decision (issue #6): the extension framework is built around a keyboard
// (probe at connect time, status per keyboard), but the server belongs to
// the app: it must run with no keyboard open, so an AI app can open one. It
// is therefore an app-level extension (types.ts, AppLevelExtension, group
// "app"): never probed, no ctx.board or device, available on the desktop
// app only (the website shows it as unavailable), and off by default.
// Everything it does lives in its UI part (src/app/extensions/mcp-serverUi.tsx):
// starting the server when switched on, and its settings view (port, token,
// what to paste into each AI app). The server itself is src-tauri/src/mcp.rs
// with src/app/mcp/ and the tools in src/mcp/.

import { MCP_SERVER_EXTENSION_ID } from "./mcp-server.api.ts";
import type { AppLevelExtension } from "./types.ts";

export const mcpServerExtension: AppLevelExtension = {
  id: MCP_SERVER_EXTENSION_ID,
  name: "MCP server for AI apps",
  description:
    "Lets AI apps on this computer (Claude, ChatGPT, local models, …) read and change the open keyboard " +
    "over the Model Context Protocol, at http://127.0.0.1:8425/mcp. Their changes show up live and go into " +
    "undo. While it is on, closing the window keeps ViaLink running in the tray.",
  group: "app",
  platforms: ["desktop"],
  defaultOff: true,
};
