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

export type SandboxMode = "manifest" | "probe" | "view";

export interface StartData {
  mode: SandboxMode;
  source: string;
  /** The board, keymap and opened state; null for "manifest". */
  snapshot: Snapshot | null;
}

/** The board as plain data (BoardView without the keycode table). */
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
  layoutOptions: number;
  macroCount: number;
}

export interface Snapshot {
  board: BoardSnapshot;
  /** [layer][row][col]; undefined where the board has no key. */
  keymap: (number | null)[][][];
  /** [layer][encoder][direction]. */
  encoders: (number | null)[][][];
  /** QMK names of the keycodes on the keymap and encoders. */
  names: Record<number, string>;
  /** The values of the state the extension opened, by name. */
  states: Record<string, unknown>;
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
}

/** Messages the runtime sends ViaLink. */
export type RuntimeMessage =
  | { t: "call"; id: number; m: string; a: unknown[] }
  | { t: "result"; value: unknown }
  | { t: "error"; message: string }
  | { t: "height"; px: number };

/** Messages ViaLink sends the runtime. */
export type HostMessage =
  | { t: "reply"; id: number; ok: true; value: unknown }
  | { t: "reply"; id: number; ok: false; error: string }
  | { t: "snapshot"; snapshot: Snapshot };

export function sandboxRuntime(env: RuntimeEnv): void {
  void (async () => {
    const { port, start } = await env.started;
    const send = (msg: RuntimeMessage) => port.postMessage(msg);
    const describe = (err: unknown) =>
      err instanceof Error ? err.message : typeof err === "string" ? err : String(err);

    let snap = start.snapshot;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const listeners = new Set<() => void>();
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
        network: Array.isArray(def.network) ? [...(def.network as string[])] : [],
      };
      send({ t: "result", value: info });
      return;
    }

    const now = () => {
      if (!snap) throw new Error("No keyboard is connected.");
      return snap;
    };
    const codeName = (code: number) => now().names[code] ?? `0x${(code >>> 0).toString(16).padStart(4, "0")}`;
    const opened = new Map<string, unknown>();
    const ctx = {
      get board() {
        return { ...now().board, codeName };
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
      },
      /** Calls `fn` after the board, keymap or this extension's state changed; returns a function that stops it. */
      onChange(fn: () => void) {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
    };

    try {
      if (start.mode === "probe") {
        const probe = def.probe as ((c: typeof ctx) => unknown) | undefined;
        const answer = probe ? await probe(ctx) : true;
        send({ t: "result", value: answer !== false && answer !== null });
      } else {
        if (!view || !env.root) throw new Error("This extension has no view.");
        env.watchErrors?.((message) => send({ t: "error", message }));
        env.watchHeight?.((px) => send({ t: "height", px }));
        await (view.render as (root: HTMLElement, c: typeof ctx) => unknown)(env.root, ctx);
        send({ t: "result", value: true });
      }
    } catch (err) {
      send({ t: "error", message: describe(err) });
    }
  })();
}
