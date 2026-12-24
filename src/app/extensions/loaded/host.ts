// SPDX-License-Identifier: GPL-2.0-or-later
// ViaLink's end of a loaded extension's sandbox (sandbox.ts): answers the
// calls the extension's ctx makes (runtime.ts) with the extension's real
// context, and sends it the board, keymap and its state as plain data.
//
// Everything that comes out of the sandbox is untrusted: each call is checked
// (types, ranges, sizes) before it reaches the context, and the context then
// applies ViaLink's own rules (a loaded extension is "compatible": no device
// access; keymap writes are checked, queued and undoable). ViaLink-only.

import type { HostContext } from "../../../core/extensions/types.ts";
import type { StateHandle } from "../../../core/extensions/state.ts";
import type { HostMessage, RuntimeMessage, Snapshot } from "./runtime.ts";

/** Largest value one state may hold, as JSON. */
export const MAX_STATE_BYTES = 256 * 1024;
const MAX_STATES = 32;
const MAX_MESSAGE = 500;
/** An undo group the extension opened closes on its own after this long. */
export const GROUP_TIMEOUT_MS = 30_000;

export interface SessionEvents {
  /** The extension finished what it was started for (manifest, probe or first render). */
  onResult?(value: unknown): void;
  /** The extension failed, before or after its result. */
  onError?(message: string): void;
  /** The view's page height changed. */
  onHeight?(px: number): void;
}

class CallError extends Error {}

function whole(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new CallError(`${what} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function text(value: unknown, max: number, what: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new CallError(`${what} must be text of 1 to ${max} characters.`);
  }
  return value;
}

/** A JSON copy of `value`, or an error when it isn't JSON or is too big. */
function jsonCopy(value: unknown, what: string): unknown {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined) throw new CallError(`${what} must be plain data (JSON).`);
  if (json.length > MAX_STATE_BYTES) {
    throw new CallError(`${what} is too big (${json.length} bytes; at most ${MAX_STATE_BYTES}).`);
  }
  return JSON.parse(json) as unknown;
}

/** The board, keymap and opened state of `ctx`, as plain data for the sandbox. */
export function snapshotOf(
  ctx: HostContext,
  states: ReadonlyMap<string, StateHandle<unknown>>,
  theme: Snapshot["theme"],
): Snapshot {
  const b = ctx.board;
  const names: Record<number, string> = {};
  const name = (code: number | undefined) => {
    if (code === undefined) return null;
    if (!(code in names)) names[code] = b.codeName(code);
    return code;
  };
  const keymap = Array.from({ length: b.layers }, (_, layer) =>
    Array.from({ length: b.rows }, (_, row) =>
      Array.from({ length: b.cols }, (_, col) => name(ctx.keymap.get(layer, row, col))),
    ),
  );
  const encoders = Array.from({ length: b.layers }, (_, layer) =>
    Array.from({ length: b.encoderCount }, (_, index) =>
      ([0, 1] as const).map((direction) => name(ctx.keymap.getEncoder(layer, index, direction))),
    ),
  );
  return {
    board: {
      viaProtocol: b.viaProtocol,
      vialProtocol: b.vialProtocol,
      uid: b.uid.toString(),
      rows: b.rows,
      cols: b.cols,
      layers: b.layers,
      encoderCount: b.encoderCount,
      keys: b.keys.map((k) => ({ ...k })),
      encoders: b.encoders.map((e) => ({ ...e })),
      layoutOptions: b.layoutOptions,
      macroCount: b.macroCount,
    },
    keymap,
    encoders,
    names,
    states: Object.fromEntries([...states].map(([n, handle]) => [n, handle.get()])),
    theme,
  };
}

/**
 * One sandbox's connection: answers its calls through `ctx` and keeps it up
 * to date (sync). Each extension's sessions are separate; a session only
 * reaches its own extension's context.
 */
export class SandboxSession {
  private readonly states = new Map<string, StateHandle<unknown>>();
  private readonly groups = new Map<number, { close: () => void; timer: ReturnType<typeof setTimeout> }>();
  private nextGroup = 1;
  private asking = false;
  private sent = "";
  private disposed = false;

  constructor(
    private readonly ctx: HostContext | null,
    /** The extension's name, put in front of its notices, questions and undo steps. */
    private readonly name: string,
    private readonly port: MessagePort,
    private readonly theme: () => Snapshot["theme"],
    private readonly events: SessionEvents = {},
  ) {
    port.onmessage = (e: MessageEvent<unknown>) => void this.receive(e.data);
  }

  /** What the sandbox starts with: the current snapshot (null without a keyboard). */
  snapshot(): Snapshot | null {
    return this.ctx ? snapshotOf(this.ctx, this.states, this.theme()) : null;
  }

  /** Sends the sandbox the board, keymap and state when they changed since the last time. */
  sync(): void {
    if (this.disposed || !this.ctx) return;
    const snapshot = this.snapshot()!;
    const json = JSON.stringify(snapshot);
    if (json === this.sent) return;
    this.sent = json;
    this.post({ t: "snapshot", snapshot });
  }

  /** Remembers `snapshot` as sent (it went with the start message). */
  markSent(snapshot: Snapshot | null): void {
    this.sent = snapshot ? JSON.stringify(snapshot) : "";
  }

  /** Stops answering, closes any undo group the extension left open and the port. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.groups.keys()]) this.closeGroup(id);
    this.port.onmessage = null;
    this.port.close();
  }

  private post(msg: HostMessage): void {
    if (!this.disposed) this.port.postMessage(msg);
  }

  private async receive(data: unknown): Promise<void> {
    if (this.disposed || !data || typeof data !== "object") return;
    const msg = data as Partial<RuntimeMessage>;
    switch (msg.t) {
      case "result":
        this.events.onResult?.((msg as { value: unknown }).value);
        return;
      case "error": {
        const message = (msg as { message?: unknown }).message;
        this.events.onError?.(typeof message === "string" ? message.slice(0, MAX_MESSAGE) : "Unknown error.");
        return;
      }
      case "height": {
        const px = (msg as { px?: unknown }).px;
        if (typeof px === "number" && Number.isFinite(px))
          this.events.onHeight?.(Math.max(0, Math.min(px, 100_000)));
        return;
      }
      case "call": {
        const { id, m, a } = msg as { id?: unknown; m?: unknown; a?: unknown };
        if (typeof id !== "number" || !Number.isInteger(id)) return;
        try {
          if (typeof m !== "string" || !Array.isArray(a)) throw new CallError("Malformed call.");
          const value = await this.answer(m, a);
          this.post({ t: "reply", id, ok: true, value });
        } catch (err) {
          this.post({ t: "reply", id, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
    }
  }

  private context(): HostContext {
    if (!this.ctx) throw new CallError("No keyboard is connected.");
    return this.ctx;
  }

  private async answer(method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "keymap.set": {
        const ctx = this.context();
        const b = ctx.board;
        const layer = whole(args[0], 0, b.layers - 1, "The layer");
        const row = whole(args[1], 0, b.rows - 1, "The row");
        const col = whole(args[2], 0, b.cols - 1, "The column");
        const code = whole(args[3], 0, 0xffff, "The keycode");
        if (ctx.keymap.get(layer, row, col) === undefined) {
          throw new CallError(`This keyboard has no key at row ${row}, column ${col}.`);
        }
        await ctx.keymap.set(layer, row, col, code);
        return null;
      }
      case "keymap.setEncoder": {
        const ctx = this.context();
        const b = ctx.board;
        if (b.encoderCount === 0) throw new CallError("This keyboard has no encoders.");
        const layer = whole(args[0], 0, b.layers - 1, "The layer");
        const index = whole(args[1], 0, b.encoderCount - 1, "The encoder");
        const direction = whole(args[2], 0, 1, "The direction") as 0 | 1;
        const code = whole(args[3], 0, 0xffff, "The keycode");
        await ctx.keymap.setEncoder(layer, index, direction, code);
        return null;
      }
      case "keycodes.parse": {
        const name = text(args[0], 200, "The keycode name");
        return this.context().board.keycodes.parse(name);
      }
      case "keycodes.name":
        return this.context().board.codeName(whole(args[0], 0, 0xffff, "The keycode"));
      case "state.open": {
        const ctx = this.context();
        const name = text(args[0], 64, "The state's name");
        if (!/^[\w.-]+$/.test(name))
          throw new CallError("A state's name may use letters, digits, _ . and - only.");
        let handle = this.states.get(name);
        if (!handle) {
          if (this.states.size >= MAX_STATES) throw new CallError(`At most ${MAX_STATES} states.`);
          const options = (args[1] ?? {}) as { default?: unknown; persist?: unknown; version?: unknown };
          const persist = options.persist ?? "layout";
          if (persist !== "layout" && persist !== "browser") {
            throw new CallError('persist must be "layout" or "browser".');
          }
          const version = options.version === undefined ? 1 : whole(options.version, 1, 1000, "The version");
          handle = ctx.state(name, {
            default: jsonCopy(options.default ?? null, "The default"),
            persist,
            version,
          });
          this.states.set(name, handle);
        }
        return handle.get();
      }
      case "state.set": {
        const name = text(args[0], 64, "The state's name");
        const handle = this.states.get(name);
        if (!handle) throw new CallError(`Open the state "${name}" with ctx.state first.`);
        handle.set(jsonCopy(args[1], `The value of "${name}"`));
        return null;
      }
      case "notify": {
        const message = `${this.name}: ${text(args[1], MAX_MESSAGE, "The message")}`;
        if (args[0] === "error") this.context().notify.error(message);
        else this.context().notify.info(message);
        return null;
      }
      case "confirm": {
        const ctx = this.context();
        const message = text(args[0], MAX_MESSAGE, "The question");
        if (this.asking) throw new CallError("Another question is still open.");
        this.asking = true;
        try {
          return await ctx.ui.confirm(`${this.name}: ${message}`);
        } finally {
          this.asking = false;
        }
      }
      case "group.start": {
        const ctx = this.context();
        const label = text(args[0], 100, "The undo step's name");
        if (this.groups.size > 0) throw new CallError("An undo group is already open.");
        const id = this.nextGroup++;
        let close!: () => void;
        const done = new Promise<void>((resolve) => (close = resolve));
        void ctx.history.group(`${this.name}: ${label}`, () => done);
        this.groups.set(id, { close, timer: setTimeout(() => this.closeGroup(id), GROUP_TIMEOUT_MS) });
        return id;
      }
      case "group.end":
        this.closeGroup(whole(args[0], 1, Number.MAX_SAFE_INTEGER, "The group"));
        return null;
      default:
        throw new CallError(`Unknown call "${method}".`);
    }
  }

  private closeGroup(id: number): void {
    const group = this.groups.get(id);
    if (!group) return;
    this.groups.delete(id);
    clearTimeout(group.timer);
    group.close();
  }
}
