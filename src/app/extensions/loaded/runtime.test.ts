// SPDX-License-Identifier: GPL-2.0-or-later
// The sandbox runtime (runtime.ts) and ViaLink's end (host.ts) talking over a
// real MessageChannel to a simulated keyboard: what a loaded extension's ctx
// can do, and every check on what it sends. The frame around them
// (sandbox.ts) needs a browser: loaded.test.tsx pins its settings, and it was
// checked by hand in Chrome and WebKitGTK (opaque origin, no WebHID, no
// network but the declared sites, no parent access, no navigating away).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CompatibleExtension, HostContext, KeyboardExtension } from "../../../core/extensions/types.ts";
import { Keyboard } from "../../../core/keyboard.ts";
import { SimulatedKeyboard } from "../../../core/sim/simulatedKeyboard.ts";
import { RequestQueue } from "../../../core/transport/queue.ts";
import { MAX_STATE_BYTES, SandboxSession } from "./host.ts";
import { sandboxRuntime, type ManifestInfo, type SandboxMode } from "./runtime.ts";
import { dependencyProblem, manifestProblem } from "./store.ts";

const NOTHING_MORE = {
  requires: [],
  optional: [],
  conflicts: [],
  hooks: [],
  marks: false,
  group: "compatible" as const,
  commands: [],
  firmware: null,
};
const THEME = { dark: false, text: "#000", accent: "#0f766e" };
const open: (() => void)[] = [];
afterEach(() => open.splice(0).forEach((close) => close()));

/** A board with a context for one compatible extension, as a loaded one gets. */
async function board() {
  const sim = new SimulatedKeyboard({
    compressedDefinition: new Uint8Array(
      readFileSync(resolve(process.cwd(), "fixtures/definitions/test_2x2_encoder.vial.json.xz")),
    ),
    rows: 2,
    cols: 2,
    layers: 2,
    encoderCount: 1,
  });
  await sim.open();
  const ext: CompatibleExtension<object> = {
    id: "test.loaded",
    name: "Test",
    description: "",
    group: "compatible",
    probe: async () => ({}),
  };
  const kb = await Keyboard.load(new RequestQueue(sim, { retryDelayMs: 0 }), {
    extensions: [ext as KeyboardExtension<unknown>],
  });
  return { kb, ctx: kb.contextOf(ext as KeyboardExtension<unknown>) as HostContext };
}

/**
 * Runs `plugin` (the file's default export) in the runtime against `ctx`, as
 * a sandbox would. Resolves with its result; rejects with its error.
 */
function run(plugin: unknown, mode: SandboxMode, ctx: HostContext | null, root: unknown = null) {
  const channel = new MessageChannel();
  let settle!: { resolve: (v: unknown) => void; reject: (e: Error) => void };
  const result = new Promise<unknown>((resolve, reject) => (settle = { resolve, reject }));
  const errors: string[] = [];
  let done = false;
  const session = new SandboxSession(ctx, "Test", channel.port1, () => THEME, {
    onResult: (v) => ((done = true), settle.resolve(v)),
    onError: (m) => (done ? errors.push(m) : ((done = true), settle.reject(new Error(m)))),
  });
  sandboxRuntime({
    started: Promise.resolve({ port: channel.port2, start: { mode, source: "", ...session.start() } }),
    importModule: async () => ({ default: plugin }),
    root: root as HTMLElement | null,
  });
  open.push(() => {
    session.dispose();
    channel.port2.close();
  });
  return { result, session, errors };
}

const plugin = (more: object = {}) => ({ id: "test.loaded", name: "Test", version: "1.0.0", ...more });

/** The ctx a loaded extension gets (runtime.ts), as far as these tests use it. */
interface Ctx {
  keymap: {
    get(layer: number, row: number, col: number): number | undefined;
    set(layer: number, row: number, col: number, code: number): Promise<void>;
    setEncoder(layer: number, index: number, direction: number, code: number): Promise<void>;
  };
  keycodes: { parse(name: string): Promise<number> };
  state<T>(
    name: string,
    o: { default: T; persist?: string },
  ): Promise<{ get(): T; set(v: T): Promise<void> }>;
  history: { group<T>(label: string, f: () => Promise<T>): Promise<T> };
  notify: { info(m: string): void };
  ui: { confirm(m: string): Promise<boolean> };
  onChange(fn: () => void): () => void;
}

/** Runs `fn` with the ctx of an extension's view and resolves with what it returned. */
async function inView<T>(ctx: HostContext, fn: (c: Ctx) => Promise<T>): Promise<T> {
  const root: { out?: T } = {};
  const view = { title: "V", render: async (r: typeof root, c: Ctx) => void (r.out = await fn(c)) };
  await run(plugin({ view }), "view", ctx, root).result;
  return root.out as T;
}

/** Waits until `check` holds (messages take a turn of the event loop). */
async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

describe("loaded extension manifest", () => {
  it("reads what the file says about itself", async () => {
    const info = (await run(
      plugin({
        description: "Notes",
        probe: () => true,
        view: { title: "Notes", render: () => undefined },
        network: ["https://api.example.com"],
      }),
      "manifest",
      null,
    ).result) as ManifestInfo;
    expect(info).toEqual({
      id: "test.loaded",
      name: "Test",
      version: "1.0.0",
      description: "Notes",
      view: "Notes",
      probe: true,
      network: ["https://api.example.com"],
      ...NOTHING_MORE,
    });
    expect(((await run(plugin(), "manifest", null).result) as ManifestInfo).network).toEqual([]);
  });

  it("refuses a file that isn't an extension, saying why", async () => {
    await expect(run(undefined, "manifest", null).result).rejects.toThrow(/export default/);
    await expect(run({ id: "a.b", name: "X" }, "manifest", null).result).rejects.toThrow(/no version/);
    await expect(run(plugin({ view: { title: "V" } }), "manifest", null).result).rejects.toThrow(/render/);
    await expect(run(plugin({ probe: 3 }), "manifest", null).result).rejects.toThrow(/probe must be/);
    await expect(run(plugin({ network: "https://a.com" }), "manifest", null).result).rejects.toThrow(
      /network must be a list/,
    );
  });

  it("wants a dotted lowercase id, so it can't take a built-in extension's id", () => {
    const info: ManifestInfo = {
      id: "me.key-notes",
      name: "N",
      version: "1.0.0",
      description: "",
      view: null,
      probe: false,
      network: [],
      ...NOTHING_MORE,
    };
    expect(manifestProblem(info)).toBeNull();
    expect(manifestProblem({ ...info, id: "macros" })).toMatch(/joined by dots/);
    expect(manifestProblem({ ...info, id: "Me.Notes" })).toMatch(/joined by dots/);
    // A file can forge what the sandbox answers, types included.
    expect(manifestProblem({ ...info, view: {} as string })).toMatch(/malformed/);
    expect(manifestProblem({ ...info, network: { length: 0 } as string[] })).toMatch(/malformed/);
    expect(manifestProblem({ ...info, hooks: [null] as never })).toMatch(/malformed/);
    expect(manifestProblem({ ...info, version: "one point oh" })).toMatch(/isn't a version/);
    expect(manifestProblem({ ...info, name: "x".repeat(61) })).toMatch(/longer than 60/);
  });

  it("checks the hooks and the other extensions it names", () => {
    const info: ManifestInfo = {
      id: "me.key-notes",
      name: "N",
      version: "1.0.0",
      description: "",
      view: null,
      probe: false,
      network: [],
      ...NOTHING_MORE,
    };
    const hooks = (hook: string, phase: "before" | "after" = "after") => ({ hooks: [{ hook, phase }] });
    expect(manifestProblem({ ...info, ...hooks("layer.clear", "before") })).toBeNull();
    expect(manifestProblem({ ...info, ...hooks("layer.explode") })).toMatch(/isn't a hook it can handle/);
    expect(manifestProblem({ ...info, ...hooks("toString") })).toMatch(/isn't a hook it can handle/);
    expect(manifestProblem({ ...info, ...hooks("layer-sharing.paste") })).toMatch(/without listing/);
    const shares = { ...info, optional: ["layer-sharing"] };
    expect(manifestProblem({ ...shares, ...hooks("layer-sharing.paste") })).toBeNull();
    expect(manifestProblem({ ...shares, ...hooks("layer-sharing.share-text", "before") })).toMatch(
      /only an after phase/,
    );
    expect(manifestProblem({ ...info, requires: ["me.key-notes"] })).toMatch(/lists itself/);
    expect(manifestProblem({ ...info, conflicts: ["<b>"] })).toMatch(/isn't an extension's id/);

    // A circle of requirements would keep every extension from starting.
    const other = { id: "me.other", requires: ["me.key-notes"] } as unknown as KeyboardExtension<unknown>;
    expect(dependencyProblem(info, [other])).toBeNull();
    expect(dependencyProblem({ ...info, requires: ["me.other"] }, [other])).toMatch(/in a circle/);
  });

  it("checks the commands a nonstandard file declares", () => {
    const info: ManifestInfo = {
      id: "me.names",
      name: "N",
      version: "1.0.0",
      description: "",
      view: null,
      probe: true,
      network: [],
      ...NOTHING_MORE,
      group: "nonstandard",
      firmware: { label: "Fork", url: "https://example.com/fork" },
    };
    const sends = (...bytes: number[]) =>
      manifestProblem({ ...info, commands: [{ name: "C", kind: "read", bytes }] });
    expect(sends(0xfe, 0x0d, 0x09)).toBeNull();
    expect(sends(0xfe, 0x0d)).toMatch(/3 bytes that identify it/);
    expect(sends(0xfe)).toMatch(/2 bytes that identify it/);
    expect(sends()).toMatch(/1 bytes that identify it/);
    expect(sends(0x0f)).toMatch(/standard Vial command/);
    for (const reset of [0x06, 0x0a, 0x0b, 0x10]) expect(sends(reset)).toMatch(/would reset the keyboard/);
    expect(sends(300)).toMatch(/malformed/);
    expect(manifestProblem(info)).toMatch(/declares its commands/);
    expect(manifestProblem({ ...info, firmware: { label: "F", url: "javascript:1" } })).toMatch(/https link/);
    expect(
      manifestProblem({ ...info, group: "standard", commands: [{ name: "C", kind: "read", bytes: [1] }] }),
    ).toMatch(/Only a "nonstandard"/);
  });

  it("takes only whole https sites in network: no paths, wildcards or plain http", () => {
    const info: ManifestInfo = {
      id: "me.weather",
      name: "N",
      version: "1.0.0",
      description: "",
      view: "W",
      probe: false,
      network: ["https://api.example.com", "https://example.org:8443", "https://[::1]:9000"],
      ...NOTHING_MORE,
    };
    expect(manifestProblem(info)).toBeNull();
    for (const site of [
      "http://api.example.com",
      "https://api.example.com/",
      "https://api.example.com/v1",
      "https://*.example.com",
      "https://API.example.com",
      "https://me@example.com",
      "https://example.com:443",
      "wss://example.com",
      "*",
      "https:",
    ]) {
      expect(manifestProblem({ ...info, network: [site] }), site).toMatch(/isn't a site/);
    }
    const nine = Array.from({ length: 9 }, (_, i) => `https://s${i}.example.com`);
    expect(manifestProblem({ ...info, network: nine })).toMatch(/more than 8 sites/);
  });
});

describe("loaded extension context", () => {
  it("probes with the board and keymap; false keeps it off", async () => {
    const { ctx } = await board();
    const seen = await run(
      plugin({
        probe: (c: HostContext) => c.board.layers === 2 && c.keymap.get(0, 0, 0) === ctx.keymap.get(0, 0, 0),
      }),
      "core",
      ctx,
    ).result;
    expect(seen).toBe(true);
    expect(await run(plugin({ probe: () => false }), "core", ctx).result).toBe(false);
    expect(await run(plugin(), "core", ctx).result).toBe(true);
  });

  it("writes keys through the keyboard, as one undo step per group", async () => {
    const { kb, ctx } = await board();
    const before = [kb.getKey(0, 0, 0), kb.getKey(0, 0, 1)];
    await run(
      plugin({
        probe: async (c: {
          history: { group: (l: string, f: () => Promise<void>) => Promise<void> };
          keymap: { set: (...a: number[]) => Promise<void> };
        }) => {
          await c.history.group("Fill", async () => {
            await c.keymap.set(0, 0, 0, 0x04);
            await c.keymap.set(0, 0, 1, 0x05);
          });
          return true;
        },
      }),
      "core",
      ctx,
    ).result;
    expect([kb.getKey(0, 0, 0), kb.getKey(0, 0, 1)]).toEqual([0x04, 0x05]);
    expect(kb.history.nextUndo?.label).toBe("Test: Fill");
    await kb.history.undo();
    expect([kb.getKey(0, 0, 0), kb.getKey(0, 0, 1)]).toEqual(before);
  });

  it("checks every call: positions, keycodes, encoders, state", async () => {
    const { ctx } = await board();
    const tries = await inView(ctx, async (c) => {
      const out: string[] = [];
      const t = async (f: () => Promise<unknown>) => {
        try {
          await f();
          out.push("worked");
        } catch (e) {
          out.push((e as Error).message);
        }
      };
      await t(() => c.keymap.set(9, 0, 0, 4));
      await t(() => c.keymap.set(0, 0, 0, 0x10000));
      await t(() => c.keymap.set(0, 0, 0.5, 4));
      await t(() => c.keymap.setEncoder(0, 0, 2, 4));
      await t(() => c.state("bad name!", { default: 1 }));
      await t(async () => (await c.state("big", { default: "" })).set("x".repeat(MAX_STATE_BYTES)));
      await t(() => c.state("odd", { default: 0, persist: "cloud" }));
      await t(() => c.keycodes.parse("NOT_A_KEY"));
      return out;
    });
    expect(tries).toEqual([
      "The layer must be a whole number from 0 to 1.",
      "The keycode must be a whole number from 0 to 65535.",
      "The column must be a whole number from 0 to 1.",
      "The direction must be a whole number from 0 to 1.",
      "A state's name may use letters, digits, _ . and - only.",
      expect.stringMatching(/^The value of "big" is too big/),
      'persist must be "layout" or "browser".',
      expect.stringMatching(/NOT_A_KEY/),
    ]);
  });

  it("keeps state in the layout, as undoable changes", async () => {
    const { kb, ctx } = await board();
    const got = await inView(ctx, async (c) => {
      const notes = await c.state("notes", { default: {} });
      await notes.set({ "0,0,0": "Esc on hold" });
      return notes.get();
    });
    expect(got).toEqual({ "0,0,0": "Esc on hold" });
    expect(kb.extensionLayoutState()["test.loaded"]).toEqual({
      notes: { v: 1, value: { "0,0,0": "Esc on hold" } },
    });
    expect(kb.history.nextUndo?.label).toBe("Test: change notes");
  });

  it("sees keymap changes made elsewhere once ViaLink syncs", async () => {
    const { kb, ctx } = await board();
    const root: { changes?: number; code?: number } = {};
    const { result, session } = run(
      plugin({
        view: {
          title: "V",
          render: (r: typeof root, c: Ctx) => {
            r.changes = 0;
            c.onChange(() => {
              r.changes!++;
              r.code = c.keymap.get(1, 1, 1);
            });
          },
        },
      }),
      "view",
      ctx,
      root,
    );
    await result;
    await kb.setKey(1, 1, 1, 0x29);
    session.sync();
    session.sync(); // nothing new: not sent again
    await until(() => root.changes === 1);
    expect(root.code).toBe(0x29);
  });

  it("puts the extension's name on its notices and questions", async () => {
    const { kb, ctx } = await board();
    const said: string[] = [];
    kb.notifyHandler = (kind, message) => said.push(`${kind} ${message}`);
    kb.confirmHandler = async (messages) => (said.push(`ask ${messages.join()}`), true);
    const answer = await inView(ctx, async (c) => {
      c.notify.info("Done.");
      return c.ui.confirm("Fill layer 1?");
    });
    expect(answer).toBe(true);
    expect(said).toEqual(["info Test: Done.", "ask Test: Fill layer 1?"]);
  });

  it("closes an undo group the extension left open when its sandbox ends", async () => {
    const { kb, ctx } = await board();
    const { result, session } = run(
      plugin({
        view: {
          title: "V",
          render: (_r: unknown, c: Ctx) => {
            void c.history.group("Never ends", async () => {
              await c.keymap.set(0, 1, 1, 0x04);
              await new Promise(() => undefined);
            });
          },
        },
      }),
      "view",
      ctx,
      {},
    );
    await result;
    await until(() => kb.getKey(0, 1, 1) === 0x04);
    expect(kb.history.writing).toBe(true);
    session.dispose();
    await until(() => !kb.history.writing);
    expect(kb.history.nextUndo?.label).toBe("Test: Never ends");
  });

  it("refuses calls the runtime doesn't make, like sending to the device", async () => {
    const { ctx } = await board();
    const channel = new MessageChannel();
    const session = new SandboxSession(ctx, "Test", channel.port1, () => THEME);
    open.push(() => {
      session.dispose();
      channel.port2.close();
    });
    const reply = new Promise<unknown>((resolve) => (channel.port2.onmessage = (e) => resolve(e.data)));
    channel.port2.postMessage({ t: "call", id: 1, m: "device.request", a: [[0x01]] });
    expect(await reply).toEqual({
      t: "reply",
      id: 1,
      ok: false,
      error: expect.stringMatching(/^Only the core part/),
    });
  });
});
