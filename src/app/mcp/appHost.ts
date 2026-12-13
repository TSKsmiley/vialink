// SPDX-License-Identifier: GPL-2.0-or-later
// The desktop app's ToolHost (src/mcp/host.ts): the MCP tools act on the
// keyboard open in ViaLink, so the AI's writes go through its one
// RequestQueue and into its undo history, and the window shows them live.
// When no keyboard is open, a tool opens one through the app's own connect
// flow (App.tsx registers `connect`), as if the user had picked it.
//
// It never switches away from the keyboard the user has open: a tool that
// names another one is refused. While a layout file is being loaded from the
// window (`busy`), tools wait their turn by being refused with a message.
//
// Backups and layout files go through the Rust side (src-tauri/src/mcp.rs):
// backups in the app's data folder, mcp/backups.

import { invoke } from "@tauri-apps/api/core";
import type { Keyboard } from "../../core/keyboard.ts";
import type { NativeKeyboard } from "../../core/transport/native.ts";
import {
  WriteGuard,
  slug,
  stamp,
  type HostConnection,
  type SavedLayout,
  type ToolHost,
} from "../../mcp/host.ts";
import { ToolError } from "../../mcp/protocol.ts";
import { saveVialink } from "../../core/vialink.ts";
import { saveVil } from "../../core/vil.ts";

/** The demo keyboard's path in list_keyboards. */
export const DEMO_PATH = "demo";

const hex4 = (n: number) => n.toString(16).padStart(4, "0");

interface Open {
  kb: Keyboard;
  path: string | null;
  conn: HostConnection;
}

export class AppMcpHost implements ToolHost {
  readonly appName = `ViaLink ${__APP_VERSION__}`;
  dataFolder = "ViaLink's data folder, under mcp/";
  /** Opens a keyboard through the app's connect flow (App.tsx); null until the app registers it. */
  connect: ((path?: string) => Promise<void>) | null = null;
  /** The keyboards the app could open (the desktop app's HID list). */
  list: () => Promise<NativeKeyboard[]> = async () => [];
  /** Set while the window loads a layout file into the keyboard. */
  busy = false;
  private open: Open | null = null;
  private waiting: ((open: Open | null) => void)[] = [];

  /** Called by the app when a keyboard is connected (with its device path) or the connection ends. */
  setKeyboard(kb: Keyboard | null, path: string | null = null): void {
    if (kb === this.open?.kb) return;
    this.open = kb ? { kb, path, conn: { guard: new WriteGuard((board) => this.backup(board)) } } : null;
    if (this.open) for (const resolve of this.waiting.splice(0)) resolve(this.open);
  }

  /** The keyboard the app opens next (the app hands it over when it renders), or null after `ms`. */
  private nextKeyboard(ms: number): Promise<Open | null> {
    return new Promise((resolve) => {
      const done = (open: Open | null) => {
        clearTimeout(timer);
        this.waiting = this.waiting.filter((w) => w !== done);
        resolve(open);
      };
      const timer = setTimeout(() => done(null), ms);
      this.waiting.push(done);
    });
  }

  /** The open keyboard (a method, so a check after an await reads it afresh). */
  private current(): Open | null {
    return this.open;
  }

  private async backup(kb: Keyboard): Promise<string> {
    const saved = await this.saveLayout(
      "backups",
      `${stamp()}_${slug(kb.name)}`,
      saveVil(kb),
      saveVialink(kb, { app: this.appName }),
    );
    return saved.vil;
  }

  async listKeyboards() {
    const open = this.open;
    const devices = await this.list().catch(() => [] as NativeKeyboard[]);
    const keyboards: Record<string, unknown>[] = [];
    if (open) {
      const { kb } = open;
      const info = kb.queue.transport.info;
      const status = await kb.unlockStatus().catch(() => null);
      keyboards.push({
        path: open.path ?? undefined,
        name: kb.name,
        vid_pid: `${hex4(info.vendorId)}:${hex4(info.productId)}`,
        via_protocol: kb.viaProtocol,
        vial_protocol: kb.vialProtocol,
        locked: status ? !status.unlocked : undefined,
        open_in_vialink: true,
        demo: open.path === DEMO_PATH || undefined,
      });
    }
    for (const d of devices) {
      if (open && d.path === open.path) continue;
      keyboards.push({
        path: d.path,
        name: d.productName,
        vid_pid: `${hex4(d.vendorId)}:${hex4(d.productId)}`,
        serial: d.serial || undefined,
        open_in_vialink: false,
      });
    }
    let hint: string | undefined;
    if (keyboards.length === 0) {
      hint =
        "No Vial keyboard found. Check it is plugged in (on Linux, ViaLink needs Vial's udev rule to open it).";
    } else if (!open) {
      hint =
        devices.length === 1
          ? "No keyboard is open in ViaLink yet; the next tool call opens this one."
          : "No keyboard is open in ViaLink. Pass `keyboard` with a path to open one, or ask the user to pick one in ViaLink's window.";
    } else if (keyboards.length > 1) {
      hint =
        "The tools act on the keyboard open in ViaLink. To use another, the user switches in ViaLink's window.";
    }
    return { keyboards, ...(hint ? { hint } : {}) };
  }

  async keyboard(path?: string): Promise<{ kb: Keyboard; conn: HostConnection }> {
    if (this.busy) {
      throw new ToolError("ViaLink is loading a layout file into the keyboard. Try again once it is done.");
    }
    let open = this.open;
    if (!open) {
      if (!this.connect) throw new ToolError("ViaLink is still starting. Try again in a moment.");
      await this.connect(path);
      open = this.current() ?? (await this.nextKeyboard(5000));
      if (!open) throw new ToolError("ViaLink could not open the keyboard; its window says why.");
    }
    if (path && open.path !== path) {
      throw new ToolError(
        `ViaLink has ${open.kb.name}${open.path ? ` (${open.path})` : ""} open, and the tools act on that one. ` +
          "To use another keyboard, the user disconnects it in ViaLink's window first.",
      );
    }
    return { kb: open.kb, conn: open.conn };
  }

  saveLayout(
    folder: "backups" | "exports",
    base: string,
    vil: string,
    vialink: string,
  ): Promise<SavedLayout> {
    return invoke<SavedLayout>("mcp_save_layout", { folder, base, vil, vialink });
  }

  writeLayout(path: string, vil: string, vialink: string): Promise<SavedLayout> {
    return invoke<SavedLayout>("mcp_write_layout", { path, vil, vialink });
  }

  saveImage(base: string, svg: string): Promise<string> {
    return invoke<string>("mcp_save_image", { base, svg });
  }

  readLayout(path: string): Promise<{ text: string; name: string }> {
    return invoke<{ text: string; name: string }>("mcp_read_layout", { path });
  }
}

/** The app's one host; App.tsx keeps it up to date (useMcpServer). */
export const appMcpHost = new AppMcpHost();
