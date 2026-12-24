// SPDX-License-Identifier: GPL-2.0-or-later
// The code that runs inside a loaded extension's sandbox (sandbox.ts), next to
// the extension: it imports the extension's file, builds the `ctx` the
// extension gets and turns its calls into messages to ViaLink (host.ts), which
// checks each one and carries it out with the extension's real context.
//
// sandbox.ts puts `sandboxRuntime` into the sandbox's page as source text
// (Function.prototype.toString), so it must stay self-contained: no imports
// and no references to anything outside its own body. Types are fine (they
// are erased). Tests run it directly with a MessageChannel (runtime.test.ts).
// ViaLink-only.

/** What the sandbox's page hands the runtime. */
export interface RuntimeEnv {
  /** Resolves once, with the port to ViaLink and what to do. */
  started: Promise<{ port: MessagePort; start: StartData }>;
  /** Evaluates the extension's file and returns its module namespace. */
  importModule(source: string): Promise<unknown>;
  /** Where a view draws; null when only reading the manifest or probing. */
  root: HTMLElement | null;
  /** Calls `report` with the page's height whenever it changes (views only). */
  watchHeight?(report: (px: number) => void): void;
  /** Calls `report` with errors nothing caught (an event handler that threw). */
  watchErrors?(report: (message: string) => void): void;
}

/**
 * What a sandbox runs the file for: to read its manifest, as its core part (the
 * probe, hooks, marks and scheduled tasks, for as long as the extension runs) or
 * to draw its view.
 */
export type SandboxMode = "manifest" | "core" | "view";

export interface StartData {
  mode: SandboxMode;
  source: string;
  /** The board, keymap and opened state; null for "manifest". */
  snapshot: Snapshot | null;
  /** The keycodes' names (KeycodeTable.namesData), which don't change; null for "manifest". */
  keycodes: { codes: Record<string, number>; ids: Record<number, string>; masked: number[] } | null;
}

/** The board as plain data (BoardView without the keycode table, see ctx.keycodes). */
export interface BoardSnapshot {
  viaProtocol: number;
  vialProtocol: number;
  /** The keyboard's 64-bit id, as a decimal string. */
  uid: string;
  rows: number;
  cols: number;
  layers: number;
  encoderCount: number;
  keys: readonly unknown[];
  encoders: readonly unknown[];
  layoutLabels: readonly unknown[] | null;
  layoutOptions: number;
  macroCount: number;
  macroMemory: number;
  capabilities: unknown;
}

export interface Snapshot {
  board: BoardSnapshot;
  /** [layer][row][col]; undefined where the board has no key. */
  keymap: (number | null)[][][];
  /** [layer][encoder][direction]. */
  encoders: (number | null)[][][];
  /** The values of the state the extension opened, by name. */
  states: Record<string, unknown>;
  /** Counts the core part's ctx.changed() calls, so a view hears of them. */
  revision: number;
  theme: { dark: boolean; text: string; accent: string };
}

/** What a loaded extension's file says about itself. */
export interface ManifestInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  /** The view's title in the sidebar, or null when it has no view. */
  view: string | null;
  /** Whether it has a probe (without one it runs on every keyboard). */
  probe: boolean;
  /**
   * The sites its view may connect to ("https://api.example.com"); empty for
   * none. ViaLink warns before loading a file that asks for any.
   */
  network: string[];
  /** Extensions it needs, uses when they run, and can't run with (types.ts, ExtensionBase). */
  requires: string[];
  optional: string[];
  conflicts: string[];
  /** The hook points it handles, in the file's order. */
  hooks: { hook: string; phase: HookPhase }[];
  /** Whether it marks keycaps and layer cards. */
  marks: boolean;
  /**
   * What it may send to the keyboard, as for a built-in extension (types.ts):
   * "compatible" nothing, "standard" Vial's standard commands, "nonstandard"
   * also its own `commands`. ViaLink asks for permission before loading a file
   * that isn't "compatible".
   */
  group: "compatible" | "standard" | "nonstandard";
  commands: { name: string; kind: "read" | "write"; bytes: number[] }[];
  firmware: { label: string; url: string } | null;
}

export type HookPhase = "before" | "filter" | "after";

/** The marks an extension's decorations put on the keyboard, as plain data. */
export interface Marks {
  /** By "layer,row,col". */
  keycap: Record<string, { dot?: boolean; title?: string }>;
  /** By layer. */
  layerCard: Record<string, { text: string; title?: string }>;
}

/** Something ViaLink asks a running sandbox to do. */
export type Job =
  /** Handle hook `n` of the file's `hooks`; `can` names the functions the event offers. */
  | { what: "hook"; n: number; event: unknown; plan?: unknown; can: string[] }
  /** Run scheduled task `n` (the sandbox's own number for it). */
  | { what: "task"; n: number }
  /** Undo or redo write `n` the extension recorded. */
  | { what: "undo"; n: number }
  | { what: "redo"; n: number }
  /** Call `name` on what the probe returned, for the extension's own view. */
  | { what: "state"; name: string; args: unknown[] };

/** What a hook handler did, for ViaLink to carry out. */
export interface HookOutcome {
  vetoes: string[];
  confirms: string[];
  /** What it handed to event.put. */
  puts: unknown[];
  /** A filter's answer. */
  plan?: unknown;
}

/** Messages the runtime sends ViaLink. */
export type RuntimeMessage =
  | { t: "call"; id: number; m: string; a: unknown[] }
  | { t: "result"; value: unknown }
  | { t: "error"; message: string }
  | { t: "ran"; id: number; ok: true; value: unknown }
  | { t: "ran"; id: number; ok: false; error: string }
  | { t: "marks"; marks: Marks }
  | { t: "height"; px: number };

/** Messages ViaLink sends the runtime. */
export type HostMessage =
  | { t: "reply"; id: number; ok: true; value: unknown }
  | { t: "reply"; id: number; ok: false; error: string }
  | { t: "snapshot"; snapshot: Snapshot }
  | { t: "run"; id: number; job: Job };

export function sandboxRuntime(env: RuntimeEnv): void {
  void (async () => {
    const { port, start } = await env.started;
    const send = (msg: RuntimeMessage) => port.postMessage(msg);
    const describe = (err: unknown) =>
      err instanceof Error ? err.message : typeof err === "string" ? err : String(err);

    let snap = start.snapshot;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const listeners = new Set<() => void>();
    const tasks = new Map<number, () => unknown>();
    const writes = new Map<number, { undo: () => unknown; redo: () => unknown }>();
    let runJob: (job: Job) => Promise<unknown> = async () => {
      throw new Error("It isn't ready yet.");
    };
    /** Works out the marks again (core runs of files with decorations). */
    let mark = () => {};
    let nextId = 1;
    port.onmessage = (e: MessageEvent<HostMessage>) => {
      const msg = e.data;
      if (msg.t === "reply") {
        const waiting = pending.get(msg.id);
        if (!waiting) return;
        pending.delete(msg.id);
        if (msg.ok) waiting.resolve(msg.value);
        else waiting.reject(new Error(msg.error));
      } else if (msg.t === "snapshot") {
        snap = msg.snapshot;
        for (const fn of [...listeners]) {
          try {
            fn();
          } catch (err) {
            send({ t: "error", message: describe(err) });
          }
        }
        mark();
      } else if (msg.t === "run") {
        runJob(msg.job)
          .then((value) => send({ t: "ran", id: msg.id, ok: true, value }))
          .catch((err: unknown) => send({ t: "ran", id: msg.id, ok: false, error: describe(err) }));
      }
    };
    const call = (m: string, ...a: unknown[]) =>
      new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ t: "call", id, m, a });
      });

    let mod: unknown;
    try {
      mod = await env.importModule(start.source);
    } catch (err) {
      send({ t: "error", message: `The file doesn't run: ${describe(err)}` });
      return;
    }
    const def = (mod && typeof mod === "object" ? (mod as { default?: unknown }).default : undefined) as
      Record<string, unknown> | undefined;
    const text = (key: string) => (def && typeof def[key] === "string" ? (def[key] as string) : "");
    const view = def?.view as { title?: unknown; render?: unknown } | undefined;
    const list = (key: string) => (Array.isArray(def?.[key]) ? [...(def[key] as unknown[])] : []);
    const badList = ["requires", "optional", "conflicts"].find(
      (key) =>
        def?.[key] !== undefined &&
        !(Array.isArray(def[key]) && list(key).every((x) => typeof x === "string")),
    );
    const group = def?.group === undefined ? "compatible" : def.group;
    const commands = list("commands") as ManifestInfo["commands"];
    const firmware = def?.firmware as ManifestInfo["firmware"] | undefined;
    type Handler = { hook: string; phase: HookPhase; run: (...args: unknown[]) => unknown };
    const hooks = list("hooks") as Handler[];
    const decorations = def?.decorations as
      | {
          keycap?: (
            key: { layer: number; row: number; col: number; code: number },
            state: unknown,
          ) => unknown;
          layerCard?: (layer: number, state: unknown) => unknown;
        }
      | undefined;
    const problem = !def
      ? "The file has no `export default { … }` with the extension in it."
      : !text("id")
        ? "The extension has no id."
        : !text("name")
          ? "The extension has no name."
          : !text("version")
            ? "The extension has no version."
            : def.probe !== undefined && typeof def.probe !== "function"
              ? "probe must be a function."
              : view !== undefined &&
                  (typeof view !== "object" ||
                    typeof view.title !== "string" ||
                    !view.title ||
                    typeof view.render !== "function")
                ? "view needs a title and a render(root, ctx) function."
                : def.network !== undefined &&
                    (!Array.isArray(def.network) || !def.network.every((n) => typeof n === "string"))
                  ? 'network must be a list of sites, like ["https://api.example.com"].'
                  : badList
                    ? `${badList} must be a list of extension ids.`
                    : (def.hooks !== undefined && !Array.isArray(def.hooks)) ||
                        !hooks.every(
                          (h) =>
                            h &&
                            typeof h.hook === "string" &&
                            ["before", "filter", "after"].includes(h.phase) &&
                            typeof h.run === "function",
                        )
                      ? "hooks must be a list of { hook, phase, run }, with phase before, filter or after."
                      : decorations !== undefined &&
                          (!decorations ||
                            typeof decorations !== "object" ||
                            [decorations.keycap, decorations.layerCard].some(
                              (f) => f !== undefined && typeof f !== "function",
                            ))
                        ? "decorations takes the functions keycap and layerCard."
                        : !["compatible", "standard", "nonstandard"].includes(group as string)
                          ? 'group must be "compatible", "standard" or "nonstandard".'
                          : (def.commands !== undefined && !Array.isArray(def.commands)) ||
                              !commands.every(
                                (c) =>
                                  c &&
                                  typeof c.name === "string" &&
                                  (c.kind === "read" || c.kind === "write") &&
                                  Array.isArray(c.bytes),
                              )
                            ? 'commands must be a list of { name, kind, bytes }, with kind "read" or "write".'
                            : null;
    if (problem || !def) {
      send({ t: "error", message: problem ?? "" });
      return;
    }
    if (start.mode === "manifest") {
      const info: ManifestInfo = {
        id: text("id"),
        name: text("name"),
        version: text("version"),
        description: text("description"),
        view: view ? (view.title as string) : null,
        probe: typeof def.probe === "function",
        network: list("network") as string[],
        requires: list("requires") as string[],
        optional: list("optional") as string[],
        conflicts: list("conflicts") as string[],
        hooks: hooks.map(({ hook, phase }) => ({ hook, phase })),
        marks: !!(decorations?.keycap || decorations?.layerCard),
        group: group as ManifestInfo["group"],
        commands: commands.map(({ name, kind, bytes }) => ({ name, kind, bytes: [...bytes] })),
        firmware: firmware ? { label: String(firmware.label), url: String(firmware.url) } : null,
      };
      send({ t: "result", value: info });
      return;
    }

    const now = () => {
      if (!snap) throw new Error("No keyboard is connected.");
      return snap;
    };
    /** The part of the keycode table (core/keycodes/table.ts) that is plain data. */
    const keycodes = {
      resolve(name: string): number {
        const codes = start.keycodes?.codes ?? {};
        if (!Object.hasOwn(codes, name)) throw new Error(`unable to resolve qmk_id=${name}`);
        return codes[name];
      },
      serialize(code: number): string {
        const { ids, masked } = start.keycodes ?? {
          ids: {} as Record<number, string>,
          masked: [] as number[],
        };
        const holds = masked.includes(code & 0xff00);
        const outer = ids[holds ? code & 0xff00 : code];
        const inner = holds ? ids[code & 0xff] : "";
        return outer !== undefined && inner !== undefined
          ? outer.split("kc").join(holds ? inner : "kc")
          : `0x${code.toString(16)}`;
      },
    };
    /** As Keyboard.codeName. */
    const codeName = (code: number) => keycodes.serialize(code);
    const opened = new Map<string, unknown>();
    const failed = (err: unknown) => send({ t: "error", message: describe(err) });
    /** Starts a scheduled task: ViaLink's scheduler says when, the function runs here. */
    const schedule = (
      how: "every" | "once" | "idle",
      ms: number,
      fn: () => unknown,
      options: { name: string; kind?: string },
    ) => {
      const n = nextId++;
      tasks.set(n, fn);
      call("schedule.start", n, how, ms, { name: options?.name, kind: options?.kind }).catch((err) => {
        tasks.delete(n);
        failed(err);
      });
      return {
        stop() {
          if (tasks.delete(n)) call("schedule.stop", n).catch(() => undefined);
        },
      };
    };
    const ctx = {
      get board() {
        return { ...now().board, codeName, keycodes };
      },
      keymap: {
        get: (layer: number, row: number, col: number) => now().keymap[layer]?.[row]?.[col] ?? undefined,
        getEncoder: (layer: number, index: number, direction: 0 | 1) =>
          now().encoders[layer]?.[index]?.[direction] ?? undefined,
        set: async (layer: number, row: number, col: number, code: number) => {
          await call("keymap.set", layer, row, col, code);
        },
        setEncoder: async (layer: number, index: number, direction: 0 | 1, code: number) => {
          await call("keymap.setEncoder", layer, index, direction, code);
        },
      },
      keycodes: {
        /** The keycode a QMK name or expression stands for ("KC_A", "LT(1, KC_SPC)"). */
        parse: (name: string) => call("keycodes.parse", name) as Promise<number>,
        /** A keycode's QMK name. */
        name: (code: number) => call("keycodes.name", code) as Promise<string>,
      },
      async state<T>(
        name: string,
        options: { default: T; persist?: "layout" | "browser"; version?: number },
      ) {
        const value = await call("state.open", name, {
          default: options.default,
          persist: options.persist,
          version: options.version,
        });
        opened.set(name, value);
        const current = () => {
          const states = snap?.states ?? {};
          return (name in states ? states[name] : opened.get(name)) as T;
        };
        return {
          get: current,
          set: async (next: T) => {
            opened.set(name, next);
            if (snap) snap = { ...snap, states: { ...snap.states, [name]: next } };
            await call("state.set", name, next);
          },
        };
      },
      history: {
        /** Records a write the board accepted, with how to undo and redo it (the core part only). */
        record(write: { label: string; undo: () => unknown; redo: () => unknown }) {
          const n = nextId++;
          writes.set(n, write);
          call("history.record", n, write.label).catch(failed);
        },
        async group<T>(label: string, action: () => Promise<T>): Promise<T> {
          const id = await call("group.start", label);
          try {
            return await action();
          } finally {
            await call("group.end", id);
          }
        },
      },
      notify: {
        info: (message: string) => void call("notify", "info", message).catch(() => undefined),
        error: (message: string) => void call("notify", "error", message).catch(() => undefined),
      },
      ui: {
        confirm: (message: string) => call("confirm", message) as Promise<boolean>,
        overlay(overlay: { anchor: string; title: string; body?: string }) {
          const n = nextId++;
          call("overlay.open", n, { ...overlay }).catch(failed);
          return { close: () => void call("overlay.close", n).catch(() => undefined) };
        },
      },
      schedule: {
        every: (ms: number, fn: () => unknown, o: { name: string }) => schedule("every", ms, fn, o),
        once: (ms: number, fn: () => unknown, o: { name: string }) => schedule("once", ms, fn, o),
        idle: (fn: () => unknown, o: { name: string }) => schedule("idle", 0, fn, o),
      },
      /** Says that something the marks or the view show changed (state you keep yourself). */
      changed() {
        mark();
        call("changed").catch(() => undefined);
      },
      /** Calls `fn` after the board, keymap or this extension's state changed; returns a function that stops it. */
      onChange(fn: () => void) {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
    };

    // Commands go through the core part, which holds what the board said; views call its state.
    if (start.mode === "core" && group !== "compatible") {
      Object.assign(ctx, {
        device: {
          request: (data: Uint8Array, options?: object) => call("device.request", data, options),
          requestMany: (data: readonly Uint8Array[], options?: object) =>
            call("device.requestMany", [...data], options),
          ensureUnlocked: async (reason: string) => void (await call("device.ensureUnlocked", reason)),
        },
      });
    }

    try {
      const runTask = async (n: number) => {
        await tasks.get(n)?.();
      };
      if (start.mode === "core") {
        env.watchErrors?.((message) => send({ t: "error", message }));
        const probe = def.probe as ((c: typeof ctx) => unknown) | undefined;
        /** The extension's state: what its probe returned, given to its hooks and marks. */
        const state = probe ? await probe(ctx) : true;
        const runs = state !== false && state !== null;
        runJob = async (job) => {
          if (job.what === "task") return runTask(job.n);
          if (job.what === "undo" || job.what === "redo") {
            await writes.get(job.n)?.[job.what]();
            return undefined;
          }
          if (job.what === "state") {
            const member =
              state && typeof state === "object" && !(job.name in Object.prototype)
                ? (state as Record<string, unknown>)[job.name]
                : undefined;
            if (member === undefined) throw new Error(`The extension's state has no "${job.name}".`);
            return typeof member === "function"
              ? await (member as (...a: unknown[]) => unknown).apply(state, job.args)
              : member;
          }
          const handler = hooks[job.n];
          const out: HookOutcome = { vetoes: [], confirms: [], puts: [] };
          const event: Record<string, unknown> = { ...(job.event as object) };
          if (job.can.includes("preventDefault"))
            event.preventDefault = (reason: string) => void out.vetoes.push(String(reason));
          if (job.can.includes("requireConfirm"))
            event.requireConfirm = (message: string) => void out.confirms.push(String(message));
          if (job.can.includes("put")) event.put = (value: unknown) => void out.puts.push(value);
          if (handler.phase === "filter") out.plan = await handler.run(job.plan, event, ctx, state);
          else await handler.run(event, ctx, state);
          return out;
        };
        let marked = "";
        if (runs && (decorations?.keycap || decorations?.layerCard)) {
          mark = () => {
            const { board, keymap } = now();
            const marks: Marks = { keycap: {}, layerCard: {} };
            try {
              for (let layer = 0; layer < board.layers; layer++) {
                const card = decorations.layerCard?.(layer, state);
                if (card) marks.layerCard[layer] = card as Marks["layerCard"][string];
                if (!decorations.keycap) continue;
                for (const { row, col } of board.keys as { row: number; col: number }[]) {
                  const code = keymap[layer]?.[row]?.[col] ?? 0;
                  const key = decorations.keycap({ layer, row, col, code }, state);
                  if (key) marks.keycap[`${layer},${row},${col}`] = key as Marks["keycap"][string];
                }
              }
            } catch (err) {
              failed(err);
              return;
            }
            const json = JSON.stringify(marks);
            if (json === marked) return;
            marked = json;
            send({ t: "marks", marks: JSON.parse(json) as Marks });
          };
        }
        send({ t: "result", value: runs });
        // After the result: marks that fail are an error to show, not a failed probe.
        mark();
      } else {
        runJob = async (job) => (job.what === "task" ? runTask(job.n) : undefined);
        if (!view || !env.root) throw new Error("This extension has no view.");
        env.watchErrors?.((message) => send({ t: "error", message }));
        env.watchHeight?.((px) => send({ t: "height", px }));
        // What the probe returned lives in the core part: each member is a function here that
        // asks for it (state.set(0, x), state.count()).
        const state = new Proxy({} as Record<string, unknown>, {
          get: (_target, name) =>
            typeof name !== "string" || name === "then"
              ? undefined
              : (...args: unknown[]) => call("state.call", name, args),
        });
        await (view.render as (root: HTMLElement, c: typeof ctx, s: typeof state) => unknown)(
          env.root,
          ctx,
          state,
        );
        send({ t: "result", value: true });
      }
    } catch (err) {
      send({ t: "error", message: describe(err) });
    }
  })();
}
