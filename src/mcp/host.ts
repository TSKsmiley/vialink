// SPDX-License-Identifier: GPL-2.0-or-later
// Where the MCP tools (tools.ts) get their keyboard and files from: a
// ToolHost. The desktop app's host (src/app/mcp/appHost.ts) hands them the
// keyboard open in ViaLink, so the AI's changes go through its one
// RequestQueue and into its undo history; the Node test server
// (src/mcp/demoHost.ts) hands them the simulated KLOR.
//
// WriteGuard wraps every write the same way in both: a backup of the layout
// before the first write to a keyboard, extension questions answered only
// with the model's confirm: true, and unlock and confirmation failures turned
// into messages the model can act on. Nothing here unlocks a board: while a
// tool writes, the keyboard's unlock handler is off, so a write that needs an
// unlocked board fails with an UnlockRequiredError naming the keys to hold.

import { OperationCancelledError, OperationVetoedError } from "../core/extensions/hooks.ts";
import { UnlockRequiredError, type Keyboard } from "../core/keyboard.ts";
import { ToolError } from "./protocol.ts";

/** Paths of a saved layout: the .vil, and the .vialink next to it (which keeps layer names). */
export interface SavedLayout {
  vil: string;
  vialink: string;
}

/** A host's handle on one open keyboard; tools only pass it back. */
export interface HostConnection {
  readonly guard: WriteGuard;
}

export interface ToolHost {
  /** Who wrote a .vialink file (its manifest's `app`). */
  readonly appName: string;
  /** Where backups and exports go, in words, for tool descriptions. */
  readonly dataFolder: string;
  /** The keyboards ViaLink can see, each with whether it is the one tools act on. */
  listKeyboards(): Promise<{ keyboards: Record<string, unknown>[]; hint?: string }>;
  /** The keyboard a tool works on (`path` when given); throws a ToolError when there is none. */
  keyboard(path?: string): Promise<{ kb: Keyboard; conn: HostConnection }>;
  /** Saves the layout under the data folder (backups/ or exports/). */
  saveLayout(folder: "backups" | "exports", base: string, vil: string, vialink: string): Promise<SavedLayout>;
  /** Saves the layout where the user asked (`path` ends in .vil; the .vialink goes next to it). */
  writeLayout(path: string, vil: string, vialink: string): Promise<SavedLayout>;
  /** Saves a picture (SVG text) as exports/<base>.svg under the data folder; resolves with its path. */
  saveImage(base: string, svg: string): Promise<string>;
  /** Reads a .vil or .vialink file; resolves with its text and file name. */
  readLayout(path: string): Promise<{ text: string; name: string }>;
}

/** The matrix positions to hold for an unlock, with what each key is on layer 0. */
export async function unlockKeys(kb: Keyboard): Promise<{ row: number; col: number; description: string }[]> {
  const status = await kb.unlockStatus();
  return status.keys.map(({ row, col }) => {
    const code = kb.getKey(0, row, col);
    const name = code === undefined ? "?" : kb.keycodes.serialize(code);
    return { row, col, description: `the key at row ${row}, col ${col} (${name} on layer 0)` };
  });
}

/** "The keyboard is locked…", naming the keys to hold. */
export async function unlockMessage(kb: Keyboard, what: string): Promise<string> {
  const keys = await unlockKeys(kb);
  const hold = keys.length > 0 ? keys.map((k) => k.description).join(" + ") : "the keyboard's unlock keys";
  return (
    `${what} The keyboard is locked (Vial's security lock), and ViaLink will not bypass it. ` +
    `To unlock, the user holds ${hold} on the keyboard: call the unlock tool and tell the user to hold ` +
    "those keys until it reports success, or unlock it in ViaLink's window. Then try again."
  );
}

export function stamp(date = new Date()): string {
  return date
    .toISOString()
    .replace(/:/g, "-")
    .replace(/\.\d+Z$/, "Z");
}

export function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "keyboard"
  );
}

/** One keyboard's write bookkeeping: its backup, and notices extensions sent during tool calls. */
export class WriteGuard {
  /** Where the backup taken before the first write went (.vil), once taken. */
  backup: string | null = null;
  private notices: string[] = [];
  private readonly saveBackup: (kb: Keyboard) => Promise<string>;

  constructor(saveBackup: (kb: Keyboard) => Promise<string>) {
    this.saveBackup = saveBackup;
  }

  /** Notices extensions sent since the last call (e.g. a paste that skipped keys). */
  takeNotices(): string[] {
    return this.notices.splice(0);
  }

  /**
   * Runs a write: backs the layout up before the first write to this board,
   * and turns unlock and confirmation failures into messages for the model.
   * For the duration, the keyboard's handlers are the model's: no unlock
   * prompt, questions answered with `confirm`, notices collected (and still
   * passed to the handler that was there). They are put back afterwards.
   */
  async run<T>(
    kb: Keyboard,
    options: { confirm?: boolean },
    action: () => Promise<T>,
  ): Promise<{ result: T; backup: string | null }> {
    let made: string | null = null;
    if (!this.backup) {
      this.backup = await this.saveBackup(kb);
      made = this.backup;
    }
    let questions: readonly string[] = [];
    const saved = { unlock: kb.unlockHandler, confirm: kb.confirmHandler, notify: kb.notifyHandler };
    kb.unlockHandler = null;
    kb.confirmHandler = async (asked) => {
      questions = asked;
      return options.confirm === true;
    };
    kb.notifyHandler = (kind, message) => {
      this.notices.push(message);
      saved.notify?.(kind, message);
    };
    try {
      return { result: await action(), backup: made };
    } catch (err) {
      if (err instanceof UnlockRequiredError) throw new ToolError(await unlockMessage(kb, err.message));
      if (err instanceof OperationCancelledError) {
        throw new ToolError(
          `Nothing was written: this change needs a confirmation first:\n- ${questions.join("\n- ")}\n` +
            "Ask the user, and call the tool again with confirm: true if they agree.",
        );
      }
      if (err instanceof OperationVetoedError) throw new ToolError(`Nothing was written: ${err.message}`);
      throw err;
    } finally {
      kb.unlockHandler = saved.unlock;
      kb.confirmHandler = saved.confirm;
      kb.notifyHandler = saved.notify;
    }
  }
}
