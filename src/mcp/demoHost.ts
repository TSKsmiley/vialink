// SPDX-License-Identifier: GPL-2.0-or-later
// A ToolHost for Node with the demo keyboard (the simulated KLOR, demo.ts)
// and files under a data folder: what the MCP test server (devserver.ts) and
// the smoke test (scripts/mcp_smoke.mjs) run the tools against. Real
// keyboards are served only by the desktop app (src/app/mcp/appHost.ts),
// which owns the device; nothing in Node opens one.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Keyboard, UnsupportedProtocolError } from "../core/keyboard.ts";
import { RequestQueue } from "../core/transport/queue.ts";
import { DEMO_PATH, demoKeyboard } from "./demo.ts";
import { WriteGuard, slug, stamp, type HostConnection, type SavedLayout, type ToolHost } from "./host.ts";
import { saveVil } from "../core/vil.ts";
import { saveVialink } from "../core/vialink.ts";
import { ToolError } from "./protocol.ts";

const hex4 = (n: number) => n.toString(16).padStart(4, "0");

function expandPath(p: string): string {
  const expanded = p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p;
  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

export class DemoHost implements ToolHost {
  readonly appName = "ViaLink MCP test server";
  readonly dataDir: string;
  private readonly locked: boolean;
  private open: { kb: Keyboard; conn: HostConnection } | null = null;

  constructor(options: { dataDir: string; locked?: boolean }) {
    this.dataDir = options.dataDir;
    this.locked = options.locked ?? false;
  }

  get dataFolder(): string {
    return this.dataDir;
  }

  async listKeyboards() {
    const { kb } = await this.keyboard();
    const status = await kb.unlockStatus();
    return {
      keyboards: [
        {
          path: DEMO_PATH,
          name: kb.name,
          vid_pid: `${hex4(kb.queue.transport.info.vendorId)}:${hex4(kb.queue.transport.info.productId)}`,
          via_protocol: kb.viaProtocol,
          vial_protocol: kb.vialProtocol,
          locked: !status.unlocked,
          open_in_vialink: true,
          demo: true,
        },
      ],
    };
  }

  async keyboard(path?: string) {
    if (path && path !== DEMO_PATH) throw new ToolError(`No keyboard at ${path}. Call list_keyboards.`);
    if (!this.open) {
      const transport = demoKeyboard({ locked: this.locked });
      await transport.open();
      const queue = new RequestQueue(transport);
      let kb: Keyboard;
      try {
        kb = await Keyboard.load(queue);
      } catch (err) {
        await queue.close().catch(() => undefined);
        if (err instanceof UnsupportedProtocolError) throw new ToolError(err.message);
        throw err;
      }
      const guard = new WriteGuard(async (board) => {
        const saved = await this.saveLayout(
          "backups",
          `${stamp()}_${slug(board.name)}`,
          saveVil(board),
          saveVialink(board, { app: this.appName }),
        );
        return saved.vil;
      });
      this.open = { kb, conn: { guard } };
    }
    return this.open;
  }

  async saveLayout(
    folder: "backups" | "exports",
    base: string,
    vil: string,
    vialink: string,
  ): Promise<SavedLayout> {
    const dir = join(this.dataDir, folder);
    mkdirSync(dir, { recursive: true });
    const saved = { vil: join(dir, `${base}.vil`), vialink: join(dir, `${base}.vialink`) };
    writeFileSync(saved.vil, vil);
    writeFileSync(saved.vialink, vialink);
    return saved;
  }

  async writeLayout(path: string, vil: string, vialink: string): Promise<SavedLayout> {
    const saved = { vil: expandPath(path), vialink: expandPath(path).replace(/\.vil$/, ".vialink") };
    writeFileSync(saved.vil, vil);
    writeFileSync(saved.vialink, vialink);
    return saved;
  }

  async saveImage(base: string, svg: string): Promise<string> {
    const dir = join(this.dataDir, "exports");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${base}.svg`);
    writeFileSync(file, svg);
    return file;
  }

  async readLayout(path: string) {
    const p = expandPath(path);
    return { text: readFileSync(p, "utf8"), name: basename(p) };
  }

  async close(): Promise<void> {
    await this.open?.kb.queue.close().catch(() => undefined);
    this.open = null;
  }
}
