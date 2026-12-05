// SPDX-License-Identifier: GPL-2.0-or-later
// Wires the desktop app's MCP server to App.tsx: keeps the host
// (appHost.ts) on the keyboard that is open, and lets a tool open a keyboard
// through the app's own connect flow when none is. Starting and stopping the
// server and its bridge is the "MCP server for AI apps" extension's
// (src/app/extensions/mcp-serverUi.tsx), switched in the Extensions dialog.

import { useEffect, useRef } from "react";
import type { Keyboard } from "../../core/keyboard.ts";
import type { NativeKeyboard } from "../../core/transport/native.ts";
import { ToolError } from "../../mcp/protocol.ts";
import type { ConnectTarget } from "../connection.ts";
import { appMcpHost } from "./appHost.ts";

export function useMcpServer(options: {
  /** False in the browser: there is no server there. */
  enabled: boolean;
  /** The open keyboard, and its device path (null for none). */
  keyboard: Keyboard | null;
  path: string | null;
  /** Whether the app is on its connect screen (only then may a tool open a keyboard). */
  idle: boolean;
  /** A layout file is being written from the window. */
  busy: boolean;
  start: (target: ConnectTarget) => Promise<void>;
  list: () => Promise<NativeKeyboard[]>;
}) {
  const { enabled, keyboard, path, idle, busy, start, list } = options;

  useEffect(() => {
    appMcpHost.setKeyboard(keyboard, path);
  }, [keyboard, path]);

  useEffect(() => {
    appMcpHost.busy = busy;
  }, [busy]);

  const latest = useRef({ idle, start, list });
  useEffect(() => {
    latest.current = { idle, start, list };
  });

  useEffect(() => {
    if (!enabled) return;
    appMcpHost.list = () => latest.current.list();
    appMcpHost.connect = async (wanted) => {
      if (!latest.current.idle) {
        throw new ToolError("ViaLink is connecting to a keyboard. Try again in a moment.");
      }
      const found = await latest.current.list();
      const device = wanted
        ? found.find((d) => d.path === wanted)
        : found.length === 1
          ? found[0]
          : undefined;
      if (!device) {
        if (wanted) throw new ToolError(`No keyboard at ${wanted}. Call list_keyboards.`);
        if (found.length === 0) {
          throw new ToolError(
            "No Vial keyboard found. Check it is plugged in (on Linux, ViaLink needs Vial's udev rule to open it).",
          );
        }
        throw new ToolError(
          `${found.length} keyboards are connected (${found.map((d) => `${d.productName} at ${d.path}`).join(", ")}). ` +
            "Pass `keyboard` with the path of the one to use, or ask the user to open one in ViaLink's window.",
        );
      }
      await latest.current.start({ kind: "native", device });
    };
    return () => {
      appMcpHost.connect = null;
    };
  }, [enabled]);
}
