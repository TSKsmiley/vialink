// SPDX-License-Identifier: GPL-2.0-or-later
// ViaLink's end of a loaded extension's sandbox (sandbox.ts): answers the
// calls the extension's ctx makes (runtime.ts) with the extension's real
// context, and sends it the board, keymap and its state as plain data.
//
// Everything that comes out of the sandbox is untrusted: each call is checked
// (types, ranges, sizes) before it reaches the context, and the context then
// applies ViaLink's own rules (a loaded extension is "compatible": no device
// access; keymap writes are checked, queued and undoable). ViaLink-only.

import type { DeviceContext, HostContext, OverlayHandle } from "../../../core/extensions/types.ts";
import type { TaskHandle } from "../../../core/scheduler.ts";
import type { StateHandle } from "../../../core/extensions/state.ts";
import type { HostMessage, Job, Marks, RuntimeMessage, Snapshot, StartData } from "./runtime.ts";

/** Largest value one state may hold, as JSON. */
export const MAX_STATE_BYTES = 256 * 1024;
const MAX_STATES = 32;
const MAX_MESSAGE = 500;
const MAX_TASKS = 32;
const MAX_OVERLAYS = 4;
const MAX_MARK_TEXT = 200;
/** Bytes in one request (a HID report). */
const MAX_REQUEST = 32;
const MAX_REQUESTS = 1024;
const MAX_RETRIES = 20;

/** What a session may do beyond the calls every sandbox has. */
export interface SessionAccess {
  /** Send commands and record writes: the core part of an extension with the permission. */
  device?: boolean;
  /** Reaches the core part's state, for the extension's view. */
  callState?(name: string, args: unknown[]): Promise<unknown>;
  /** Counts the core part's changes ({@link Snapshot.revision}). */
  revision?(): number;
}
/** An undo group the extension opened closes on its own after this long. */
export const GROUP_TIMEOUT_MS = 30_000;

export interface SessionEvents {
  /** The extension finished what it was started for (manifest, probe or first render). */
  onResult?(value: unknown): void;
  /** The extension failed, before or after its result. */
  onError?(message: string): void;
  /** The marks its decorations make changed. */
  onMarks?(marks: Marks): void;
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

/** `marks` from the sandbox with only what a mark may hold; anything else is left out. */
function cleanMarks(marks: unknown, ctx: HostContext): Marks {
  const out: Marks = { keycap: {}, layerCard: {} };
  const { keycap, layerCard } = (marks ?? {}) as { keycap?: unknown; layerCard?: unknown };
  const get = (from: unknown, key: string) =>
    from && typeof from === "object" && Object.hasOwn(from, key)
      ? ((from as Record<string, unknown>)[key] as Record<string, unknown> | null)
      : null;
  const short = (x: unknown) => (typeof x === "string" && x ? x.slice(0, MAX_MARK_TEXT) : undefined);
  for (let layer = 0; layer < ctx.board.layers; layer++) {
    const card = get(layerCard, String(layer));
    const cardText = short(card?.text);
    if (cardText) out.layerCard[layer] = { text: cardText, title: short(card?.title) };
    for (const { row, col } of ctx.board.keys) {
      const id = `${layer},${row},${col}`;
      const mark = get(keycap, id);
      if (mark) out.keycap[id] = { dot: mark.dot === true, title: short(mark.title) };
    }
  }
  return out;
}

function request(value: unknown): Uint8Array {
  // By its tag: an array from another page isn't an instance of this page's Uint8Array.
  const bytes =
    Object.prototype.toString.call(value) === "[object Uint8Array]"
      ? new Uint8Array(value as Uint8Array)
      : null;
  if (!bytes || bytes.length === 0 || bytes.length > MAX_REQUEST) {
    throw new CallError(`A request must be a Uint8Array of 1 to ${MAX_REQUEST} bytes.`);
  }
  return bytes;
}

function requestOptions(value: unknown) {
  const { retries, priority } = (value ?? {}) as { retries?: unknown; priority?: unknown };
  return {
    ...(retries !== undefined && { retries: whole(retries, 1, MAX_RETRIES, "retries") }),
    ...(priority === "low" && { priority: "low" as const }),
  };
}

/** A JSON copy of `value`, or an error when it isn't JSON or is too big. */
export function jsonCopy(value: unknown, what: string): unknown {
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
  revision = 0,
): Snapshot {
  const b = ctx.board;
  const keymap = Array.from({ length: b.layers }, (_, layer) =>
    Array.from({ length: b.rows }, (_, row) =>
      Array.from({ length: b.cols }, (_, col) => ctx.keymap.get(layer, row, col) ?? null),
    ),
  );
  const encoders = Array.from({ length: b.layers }, (_, layer) =>
    Array.from({ length: b.encoderCount }, (_, index) =>
      ([0, 1] as const).map((direction) => ctx.keymap.getEncoder(layer, index, direction) ?? null),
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
      layoutLabels: b.layoutLabels,
      layoutOptions: b.layoutOptions,
      macroCount: b.macroCount,
      macroMemory: b.macroMemory,
      capabilities: b.capabilities,
    },
    keymap,
    encoders,
    states: Object.fromEntries([...states].map(([n, handle]) => [n, handle.get()])),
    theme,
    revision,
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
  private readonly tasks = new Map<number, TaskHandle>();
  private readonly overlays = new Map<number, OverlayHandle>();
  private readonly jobs = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextJob = 1;
  private nextGroup = 1;
  /** Questions and unlocks the user is at; handlers' time doesn't count meanwhile. */
  private waiting = 0;
  private sent = "";
  private disposed = false;

  constructor(
    private readonly ctx: HostContext | null,
    /** The extension's name, put in front of its notices, questions and undo steps. */
    private readonly name: string,
    private readonly port: MessagePort,
    private readonly theme: () => Snapshot["theme"],
    private readonly events: SessionEvents = {},
    private readonly access: SessionAccess = {},
  ) {
    port.onmessage = (e: MessageEvent<unknown>) => void this.receive(e.data);
  }

  /** What the sandbox starts with: the current snapshot (null without a keyboard). */
  snapshot(): Snapshot | null {
    return this.ctx ? snapshotOf(this.ctx, this.states, this.theme(), this.access.revision?.()) : null;
  }

  /** What a sandbox starts with besides the file: the snapshot and the keycodes' names. */
  start(): Pick<StartData, "snapshot" | "keycodes"> {
    const snapshot = this.snapshot();
    this.markSent(snapshot);
    return { snapshot, keycodes: this.ctx?.board.keycodes.namesData() ?? null };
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

  /** Asks the sandbox to do `job`, on the latest board, keymap and state. Rejects with its error. */
  run(job: Job): Promise<unknown> {
    if (this.disposed) return Promise.reject(new Error("It has stopped."));
    this.sync();
    const id = this.nextJob++;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      this.post({ t: "run", id, job });
    });
  }

  /** True while a question of the extension's is open. */
  get isAsking(): boolean {
    return this.waiting > 0;
  }

  /** Remembers `snapshot` as sent (it went with the start message). */
  markSent(snapshot: Snapshot | null): void {
    this.sent = snapshot ? JSON.stringify(snapshot) : "";
  }

  /** Stops answering, and ends what the extension left open: undo groups, tasks, overlays, the port. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const id of [...this.groups.keys()]) this.closeGroup(id);
    for (const task of this.tasks.values()) task.stop();
    for (const overlay of this.overlays.values()) overlay.close();
    for (const job of this.jobs.values()) job.reject(new Error("It has stopped."));
    this.tasks.clear();
    this.overlays.clear();
    this.jobs.clear();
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
      case "ran": {
        const { id, ok, value, error } = msg as { id: number; ok: unknown; value?: unknown; error?: unknown };
        const job = this.jobs.get(id);
        if (!job) return;
        this.jobs.delete(id);
        if (ok === true) job.resolve(value);
        else
          job.reject(new Error(typeof error === "string" ? error.slice(0, MAX_MESSAGE) : "Unknown error."));
        return;
      }
      case "marks":
        if (this.ctx) this.events.onMarks?.(cleanMarks((msg as { marks?: unknown }).marks, this.ctx));
        return;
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

  /** The device access of an extension the user gave the permission. */
  private device() {
    const ctx = this.context() as Partial<DeviceContext>;
    if (!this.access.device || !ctx.device) {
      throw new CallError('Only the core part of a "standard" or "nonstandard" extension has ctx.device.');
    }
    return ctx.device;
  }

  private async userAnswers<T>(ask: () => Promise<T>): Promise<T> {
    this.waiting++;
    try {
      return await ask();
    } finally {
      this.waiting--;
    }
  }

  /**
   * Undoes or redoes write `n`. How to is in the sandbox: once that is gone the
   * step is passed over with a notice, so older steps can still be undone.
   */
  private async replay(what: "undo" | "redo", n: number, label: string): Promise<void> {
    if (this.disposed) {
      this.ctx?.notify.error(`Couldn't ${what} “${label}”: the extension that made the change has stopped.`);
      return;
    }
    await this.run({ what, n });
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
        return this.context().keycodes.parse(name);
      }
      case "keycodes.name":
        return this.context().keycodes.name(whole(args[0], 0, 0xffff, "The keycode"));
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
        if (this.waiting > 0) throw new CallError("Another question is still open.");
        return this.userAnswers(() => ctx.ui.confirm(`${this.name}: ${message}`));
      }
      case "device.request":
        return this.device().request(request(args[0]), requestOptions(args[1]));
      case "device.requestMany": {
        const list = args[0];
        if (!Array.isArray(list) || list.length > MAX_REQUESTS) {
          throw new CallError(`requestMany takes a list of at most ${MAX_REQUESTS} requests.`);
        }
        return this.device().requestMany(list.map(request), requestOptions(args[1]));
      }
      case "device.ensureUnlocked": {
        const device = this.device();
        const reason = text(args[0], 100, "The reason");
        await this.userAnswers(() => device.ensureUnlocked(`${this.name}: ${reason}`));
        return null;
      }
      case "history.record": {
        this.device();
        const n = whole(args[0], 1, Number.MAX_SAFE_INTEGER, "The write");
        const label = `${this.name}: ${text(args[1], 200, "The write's label")}`;
        this.context().history.record({
          label,
          undo: () => this.replay("undo", n, label),
          redo: () => this.replay("redo", n, label),
        });
        return null;
      }
      case "state.call": {
        if (!this.access.callState) throw new CallError("Only a view asks for the state.");
        if (!Array.isArray(args[1])) throw new CallError("Malformed call.");
        return this.access.callState(text(args[0], 64, "The state's member"), args[1]);
      }
      case "changed":
        this.context().changed();
        return null;
      case "schedule.start": {
        const { schedule } = this.context();
        const n = whole(args[0], 1, Number.MAX_SAFE_INTEGER, "The task");
        const how = args[1];
        const ms = args[2];
        const { name, kind = "background" } = (args[3] ?? {}) as { name?: unknown; kind?: unknown };
        if (typeof ms !== "number" || !(ms >= 0 && ms < 2 ** 31)) {
          throw new CallError("The time must be a number of milliseconds, 0 or more.");
        }
        if (kind !== "live" && kind !== "background")
          throw new CallError('kind must be "live" or "background".');
        if (this.tasks.has(n)) throw new CallError("That task is already scheduled.");
        if (this.tasks.size >= MAX_TASKS) throw new CallError(`At most ${MAX_TASKS} scheduled tasks.`);
        const options = { name: text(name, 60, "The task's name"), kind } as const;
        const run = async () => {
          if (how !== "every") this.tasks.delete(n);
          try {
            await this.run({ what: "task", n });
          } catch (err) {
            if (this.disposed) return;
            this.events.onError?.(err instanceof Error ? err.message : String(err));
            throw err;
          }
        };
        if (how === "every") this.tasks.set(n, schedule.every(ms, run, options));
        else if (how === "once") this.tasks.set(n, schedule.once(ms, run, options));
        else if (how === "idle") this.tasks.set(n, schedule.idle(run, options));
        else throw new CallError("Schedule with every, once or idle.");
        return null;
      }
      case "schedule.stop": {
        const n = whole(args[0], 1, Number.MAX_SAFE_INTEGER, "The task");
        this.tasks.get(n)?.stop();
        this.tasks.delete(n);
        return null;
      }
      case "overlay.open": {
        const { ui } = this.context();
        const n = whole(args[0], 1, Number.MAX_SAFE_INTEGER, "The overlay");
        const { anchor, title, body } = (args[1] ?? {}) as Record<string, unknown>;
        if (this.overlays.has(n)) throw new CallError("That overlay is already open.");
        if (this.overlays.size >= MAX_OVERLAYS) throw new CallError(`At most ${MAX_OVERLAYS} overlays.`);
        this.overlays.set(
          n,
          ui.overlay({
            anchor: text(anchor, 100, "The overlay's anchor"),
            title: `${this.name}: ${text(title, 100, "The overlay's title")}`,
            body: body === undefined ? undefined : text(body, MAX_MESSAGE, "The overlay's text"),
          }),
        );
        return null;
      }
      case "overlay.close": {
        const n = whole(args[0], 1, Number.MAX_SAFE_INTEGER, "The overlay");
        this.overlays.get(n)?.close();
        this.overlays.delete(n);
        return null;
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
