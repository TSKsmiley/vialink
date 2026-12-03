// SPDX-License-Identifier: GPL-2.0-or-later
// The MCP server's keyboards: finds them (hidraw, plus the demo with --demo),
// opens each once with its one RequestQueue and Keyboard, and wraps every
// write: a backup of the layout before the session's first write to a board,
// and unlock and confirmation errors the model can act on.
//
// Nothing here unlocks a board on its own. Writes that need an unlocked
// board fail with an UnlockRequiredError, turned into a message that names
// the keys the user has to hold (tools.ts `unlock` starts Vial's own unlock,
// which only finishes while the user holds them).

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OperationCancelledError, OperationVetoedError } from "../core/extensions/hooks.ts";
import { Keyboard, UnlockRequiredError, UnsupportedProtocolError } from "../core/keyboard.ts";
import { viaGetProtocolVersion, vialGetKeyboardId, vialGetUnlockStatus } from "../core/protocol/commands.ts";
import { RequestQueue } from "../core/transport/queue.ts";
import type { Transport } from "../core/transport/types.ts";
import { saveVialink } from "../core/vialink.ts";
import { saveVil } from "../core/vil.ts";
import { DEMO_PATH, demoKeyboard } from "./demo.ts";
import { HidrawTransport, listHidrawKeyboards, type HidrawKeyboard } from "./hidraw.ts";
import { ToolError, log } from "./server.ts";

export const APP_VERSION = "0.1.0";

export interface SessionOptions {
  /** Offer the simulated KLOR: "unlocked", "locked", or null for none. */
  demo: "unlocked" | "locked" | null;
  /** Where backups and exports go; defaults to $XDG_DATA_HOME/vialink-mcp (~/.local/share/vialink-mcp). */
  dataDir?: string;
  /** Only the demo, no hardware (tests). */
  demoOnly?: boolean;
}

export interface DeviceEntry {
  path: string;
  productName: string;
  manufacturer: string;
  vendorId: number;
  productId: number;
  serial: string;
  vialSerial: boolean;
  demo: boolean;
}

interface Connection {
  device: DeviceEntry;
  transport: Transport;
  queue: RequestQueue;
  keyboard: Keyboard | null;
  /** Where the backup taken before the first write went (.vil), once taken. */
  backup: string | null;
  notices: string[];
}

const hex4 = (n: number) => n.toString(16).padStart(4, "0");

export function defaultDataDir(): string {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "vialink-mcp");
}

function stamp(): string {
  return new Date()
    .toISOString()
    .replace(/:/g, "-")
    .replace(/\.\d+Z$/, "Z");
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "keyboard"
  );
}

export class Session {
  private readonly options: SessionOptions;
  private readonly connections = new Map<string, Connection>();
  /** Set while a tool call runs with confirm: true; answers extensions' questions with yes. */
  private confirmAll = false;
  private lastQuestions: string[] = [];

  constructor(options: SessionOptions) {
    this.options = options;
  }

  get dataDir(): string {
    return this.options.dataDir ?? defaultDataDir();
  }

  /** Every raw-HID keyboard interface, plus the demo. */
  devices(): DeviceEntry[] {
    const hw: HidrawKeyboard[] = this.options.demoOnly ? [] : listHidrawKeyboards();
    const out: DeviceEntry[] = hw.map((d) => ({ ...d, demo: false }));
    if (this.options.demo) {
      out.push({
        path: DEMO_PATH,
        productName: "Klor (demo)",
        manufacturer: "ViaLink",
        vendorId: 0xfc32,
        productId: 0x0287,
        serial: "vial:f64c2b3c (simulated)",
        vialSerial: true,
        demo: true,
      });
    }
    return out;
  }

  /** Opens a device's transport and queue (no load yet), or returns the open one. */
  private async open(path: string): Promise<Connection> {
    const existing = this.connections.get(path);
    if (existing && !existing.queue.isDisconnected) return existing;
    if (existing) this.connections.delete(path);
    const device = this.devices().find((d) => d.path === path);
    if (!device) {
      throw new ToolError(`No keyboard at ${path}. Call list_keyboards to see what is connected.`);
    }
    const transport: Transport = device.demo
      ? demoKeyboard({ locked: this.options.demo === "locked" })
      : new HidrawTransport(device);
    await transport.open();
    const conn: Connection = {
      device,
      transport,
      queue: new RequestQueue(transport),
      keyboard: null,
      backup: null,
      notices: [],
    };
    this.connections.set(path, conn);
    return conn;
  }

  /** A quick look at a device without loading it: protocol versions, uid and lock state. */
  async probe(device: DeviceEntry): Promise<Record<string, unknown>> {
    const base = {
      path: device.path,
      name: device.productName,
      manufacturer: device.manufacturer || undefined,
      vid_pid: `${hex4(device.vendorId)}:${hex4(device.productId)}`,
      serial: device.serial || undefined,
      demo: device.demo || undefined,
    };
    try {
      const conn = await this.open(device.path);
      const kb = conn.keyboard;
      if (kb) {
        const status = await kb.unlockStatus();
        return {
          ...base,
          name: kb.name,
          via_protocol: kb.viaProtocol,
          vial_protocol: kb.vialProtocol,
          locked: !status.unlocked,
          loaded: true,
        };
      }
      const q = { retries: 2 };
      const via = viaGetProtocolVersion.decode(await conn.queue.request(viaGetProtocolVersion.encode(), q));
      const id = vialGetKeyboardId.decode(await conn.queue.request(vialGetKeyboardId.encode(), q));
      const vialOk = id.vialProtocol !== 0xffffffff && id.vialProtocol < 0x100;
      const status = vialOk
        ? vialGetUnlockStatus.decode(await conn.queue.request(vialGetUnlockStatus.encode(), q))
        : null;
      return {
        ...base,
        via_protocol: via,
        vial_protocol: vialOk ? id.vialProtocol : null,
        is_vial: vialOk,
        locked: status ? !status.unlocked : undefined,
        loaded: false,
      };
    } catch (err) {
      return { ...base, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * The keyboard a tool works on: `path` when given, else the only one
   * connected (or the only one already loaded). Loads it on first use.
   */
  async keyboard(path?: string): Promise<{ kb: Keyboard; conn: Connection }> {
    let target = path;
    if (!target) {
      const loaded = [...this.connections.values()].filter((c) => c.keyboard && !c.queue.isDisconnected);
      const devices = this.devices();
      if (loaded.length === 1 && devices.some((d) => d.path === loaded[0].device.path)) {
        target = loaded[0].device.path;
      } else if (devices.length === 1) target = devices[0].path;
      else if (devices.length === 0) {
        throw new ToolError(
          "No Vial keyboard found. Plug it in (and check that this user can open /dev/hidraw*: Vial's udev rule). " +
            "Start the server with --demo to try a simulated KLOR.",
        );
      } else {
        throw new ToolError(
          `${devices.length} keyboards are connected (${devices.map((d) => `${d.productName} at ${d.path}`).join(", ")}). ` +
            "Pass `keyboard` with the path of the one to use.",
        );
      }
    }
    const conn = await this.open(target);
    if (!conn.keyboard) {
      try {
        const kb = await Keyboard.load(conn.queue);
        kb.unlockHandler = null; // never unlock on our own: writes that need it fail with UnlockRequiredError
        kb.confirmHandler = async (questions) => {
          this.lastQuestions = [...questions];
          return this.confirmAll;
        };
        kb.notifyHandler = (_kind, message) => conn.notices.push(message);
        conn.keyboard = kb;
        log(
          `loaded ${kb.name} (${target}): VIA ${kb.viaProtocol}, Vial ${kb.vialProtocol}, ${kb.layers} layers`,
        );
      } catch (err) {
        await conn.queue.close().catch(() => undefined);
        this.connections.delete(target);
        if (err instanceof UnsupportedProtocolError) throw new ToolError(err.message);
        throw err;
      }
    }
    return { kb: conn.keyboard, conn };
  }

  /** Notices extensions sent since the last call (e.g. a paste that skipped keys). */
  takeNotices(conn: Connection): string[] {
    return conn.notices.splice(0);
  }

  /** Saves the layout as .vil (and .vialink, which keeps layer names) under the data dir. */
  saveLayout(kb: Keyboard, folder: "backups" | "exports", file?: string): { vil: string; vialink: string } {
    const dir = join(this.dataDir, folder);
    mkdirSync(dir, { recursive: true });
    const base = file ?? `${stamp()}_${slug(kb.name)}`;
    const vil = join(dir, `${base}.vil`);
    const vialink = join(dir, `${base}.vialink`);
    writeFileSync(vil, saveVil(kb));
    writeFileSync(vialink, saveVialink(kb, { app: `vialink-mcp ${APP_VERSION}` }));
    return { vil, vialink };
  }

  /**
   * Runs a write: backs the layout up before the session's first write to
   * this board, and turns unlock and confirmation failures into messages for
   * the model. Resolves with the action's result and the backup made now, if any.
   */
  async write<T>(
    kb: Keyboard,
    conn: Connection,
    options: { confirm?: boolean },
    action: () => Promise<T>,
  ): Promise<{ result: T; backup: string | null }> {
    let made: string | null = null;
    if (!conn.backup) {
      const saved = this.saveLayout(kb, "backups");
      conn.backup = saved.vil;
      made = saved.vil;
      log(`backup before the first write: ${saved.vil}`);
    }
    this.confirmAll = options.confirm === true;
    this.lastQuestions = [];
    try {
      return { result: await action(), backup: made };
    } catch (err) {
      if (err instanceof UnlockRequiredError) throw new ToolError(await this.unlockMessage(kb, err.message));
      if (err instanceof OperationCancelledError) {
        throw new ToolError(
          `Nothing was written: this change needs a confirmation first:\n- ${this.lastQuestions.join("\n- ")}\n` +
            "Ask the user, and call the tool again with confirm: true if they agree.",
        );
      }
      if (err instanceof OperationVetoedError) throw new ToolError(`Nothing was written: ${err.message}`);
      throw err;
    } finally {
      this.confirmAll = false;
    }
  }

  /** "The keyboard is locked…", naming the keys to hold. */
  async unlockMessage(kb: Keyboard, what: string): Promise<string> {
    const keys = await this.unlockKeys(kb);
    const hold = keys.length > 0 ? keys.map((k) => k.description).join(" + ") : "the keyboard's unlock keys";
    return (
      `${what} The keyboard is locked (Vial's security lock), and ViaLink will not bypass it. ` +
      `To unlock, the user holds ${hold} on the keyboard: call the unlock tool and tell the user to hold ` +
      "those keys until it reports success, or unlock it in ViaLink or Vial. Then try again."
    );
  }

  /** The matrix positions to hold for an unlock, with what each key is on layer 0. */
  async unlockKeys(kb: Keyboard): Promise<{ row: number; col: number; description: string }[]> {
    const status = await kb.unlockStatus();
    return status.keys.map(({ row, col }) => {
      const code = kb.getKey(0, row, col);
      const name = code === undefined ? "?" : kb.keycodes.serialize(code);
      return { row, col, description: `the key at row ${row}, col ${col} (${name} on layer 0)` };
    });
  }

  async closeAll(): Promise<void> {
    for (const conn of this.connections.values()) await conn.queue.close().catch(() => undefined);
    this.connections.clear();
  }
}
