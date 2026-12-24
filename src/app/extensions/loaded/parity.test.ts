// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later
// One API, two ways to run it: the same extension object runs in ViaLink's page
// (as the built-in ones do) and through the sandbox runtime (as one loaded from
// a file does), and must do the same on the keyboard. A part of the API that
// only one of the two has fails here.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StateHandle } from "../../../core/extensions/state.ts";
import type { HookHandler } from "../../../core/extensions/hooks.ts";
import type { CompatibleExtension, HostContext, KeyboardExtension } from "../../../core/extensions/types.ts";
import { Keyboard } from "../../../core/keyboard.ts";
import { clearLayer, swapLayers } from "../../../core/layers.ts";
import { SimulatedKeyboard } from "../../../core/sim/simulatedKeyboard.ts";
import { RequestQueue } from "../../../core/transport/queue.ts";
import type { Decorations } from "../commands.ts";
import { hookHandlers, startCore, type CoreRun } from "./core.ts";
import { SandboxSession } from "./host.ts";
import { sandboxRuntime, type ManifestInfo } from "./runtime.ts";
import type { SandboxOpener } from "./sandbox.ts";

/** What a file's default export holds, in the types built-in extensions use. */
interface File {
  id: string;
  name: string;
  version: string;
  description: string;
  probe(ctx: HostContext): Promise<unknown>;
  hooks?: HookHandler[];
  decorations?: Decorations;
}

const THEME = { dark: false, text: "#000", accent: "#0f766e" };

/** openSandbox without a frame: the real runtime and host over a MessageChannel. */
const openHere =
  (file: File): SandboxOpener =>
  ({ mode, ctx, name, events }) => {
    const channel = new MessageChannel();
    const session = new SandboxSession(ctx, name, channel.port1, () => THEME, events);
    const snapshot = session.snapshot();
    session.markSent(snapshot);
    sandboxRuntime({
      started: Promise.resolve({ port: channel.port2, start: { mode, source: "", snapshot } }),
      importModule: async () => ({ default: file }),
      root: null,
    });
    return {
      frame: document.createElement("iframe"),
      sync: () => session.sync(),
      run: (job) => session.run(job),
      get asking() {
        return session.isAsking;
      },
      dispose: () => {
        session.dispose();
        channel.port2.close();
      },
    };
  };

type Mark = (layer: number, row: number, col: number) => { dot?: boolean; title?: string } | null;

/** The file as a built-in extension: its own functions, in the page. */
function builtIn(file: File) {
  const ext = { ...file, group: "compatible" } as CompatibleExtension<unknown>;
  const mark =
    (kb: Keyboard): Mark =>
    (layer, row, col) =>
      file.decorations?.keycap?.(
        { layer, row, col, code: kb.getKey(layer, row, col) ?? 0 },
        kb.extension(ext as KeyboardExtension<unknown>),
      ) ?? null;
  return { ext, mark };
}

/** The file as a loaded extension: everything through the sandbox. */
function loaded(file: File) {
  const info: Pick<ManifestInfo, "name" | "hooks"> = {
    name: file.name,
    hooks: (file.hooks ?? []).map(({ hook, phase }) => ({ hook, phase })),
  };
  const ext: CompatibleExtension<CoreRun> = {
    id: file.id,
    name: file.name,
    description: file.description,
    group: "compatible",
    hooks: hookHandlers(info),
    probe: (ctx) => startCore(openHere(file), info, "", ctx),
  };
  const mark =
    (kb: Keyboard): Mark =>
    (layer, row, col) =>
      kb.extension(ext as KeyboardExtension<CoreRun>)?.marks.keycap[`${layer},${row},${col}`] ?? null;
  return { ext, mark };
}

const running: { kb: Keyboard; ext: KeyboardExtension<unknown> }[] = [];
afterEach(async () => {
  for (const { kb, ext } of running.splice(0)) await kb.setExtensionEnabled(ext, false);
});

async function connect(ext: CompatibleExtension<never> | CompatibleExtension<unknown>) {
  const sim = new SimulatedKeyboard({
    compressedDefinition: new Uint8Array(
      readFileSync(resolve(process.cwd(), "fixtures/definitions/test_2x2_encoder.vial.json.xz")),
    ),
    rows: 2,
    cols: 2,
    layers: 3,
    encoderCount: 1,
  });
  await sim.open();
  const e = ext as KeyboardExtension<unknown>;
  const kb = await Keyboard.load(new RequestQueue(sim, { retryDelayMs: 0 }), { extensions: [e] });
  const said: string[] = [];
  kb.notifyHandler = (kind, message) => said.push(`${kind} ${message}`);
  running.push({ kb, ext: e });
  return { kb, said, ext: e };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

type Notes = Record<string, string>;
type NotesState = { notes: StateHandle<Notes> };

/** The guide's key memos, in the shape a file has. */
const keyNotes = (more: Partial<File> = {}): File => ({
  id: "test.notes",
  name: "Notes",
  version: "1.0.0",
  description: "",
  async probe(ctx) {
    const notes = await ctx.state<Notes>("notes", { default: { "1,0,0": "Esc", "2,0,1": "Tab" } });
    return { notes };
  },
  decorations: {
    keycap: ({ layer, row, col }, state) => {
      const note = (state as NotesState).notes.get()[`${layer},${row},${col}`];
      return note ? { dot: true, title: note } : null;
    },
  },
  hooks: [
    {
      hook: "layer.clear",
      phase: "after",
      async run(event, _ctx, state) {
        const { layer } = event as { layer: number };
        const { notes } = state as NotesState;
        const kept = Object.entries(notes.get()).filter(([key]) => !key.startsWith(`${layer},`));
        await notes.set(Object.fromEntries(kept));
      },
    },
  ],
  ...more,
});

const only = (hook: HookHandler) => keyNotes({ hooks: [hook] });

describe.each([
  ["built in", builtIn],
  ["loaded from a file", loaded],
])("an extension %s", (_how, make) => {
  it("marks keys, and follows an operation through its after hook, in one undo step", async () => {
    const { ext, mark } = make(keyNotes());
    const { kb } = await connect(ext as CompatibleExtension<unknown>);
    const at = mark(kb);
    await until(() => at(1, 0, 0) !== null);
    expect(at(1, 0, 0)).toMatchObject({ dot: true, title: "Esc" });
    expect(at(0, 0, 0)).toBeNull();

    await kb.setKey(1, 0, 0, 0x29);
    await clearLayer(kb, 1, "Clear layer 1");
    await until(() => at(1, 0, 0) === null);
    expect(at(2, 0, 1)).toMatchObject({ title: "Tab" });

    await kb.history.undo();
    expect(kb.getKey(1, 0, 0)).toBe(0x29);
    await until(() => at(1, 0, 0) !== null);
  });

  it("vetoes an operation, or has ViaLink ask first", async () => {
    const { ext } = make(
      only({
        hook: "layer.clear",
        phase: "before",
        run: (e) => {
          const event = e as typeof e & { layer: number };
          if (event.layer === 1) event.preventDefault("layer 1 is locked");
          else event.requireConfirm("Really?");
        },
      }),
    );
    const { kb } = await connect(ext as CompatibleExtension<unknown>);
    await kb.setKey(1, 0, 0, 0x29);
    await kb.setKey(2, 0, 0, 0x29);
    await expect(clearLayer(kb, 1, "Clear")).rejects.toThrow("Notes: layer 1 is locked");
    const asked: string[] = [];
    kb.confirmHandler = async (messages) => (asked.push(...messages), false);
    await expect(clearLayer(kb, 2, "Clear")).rejects.toThrow("Cancelled.");
    expect(asked).toEqual([expect.stringContaining("Really?")]);
    expect([kb.getKey(1, 0, 0), kb.getKey(2, 0, 0)]).toEqual([0x29, 0x29]);
  });

  it("can't write while an operation is being checked", async () => {
    const { ext } = make(
      only({ hook: "layer.clear", phase: "before", run: (_e, ctx) => ctx.keymap.set(0, 0, 0, 4) }),
    );
    const { kb } = await connect(ext as CompatibleExtension<unknown>);
    await kb.setKey(1, 0, 0, 0x29);
    await expect(clearLayer(kb, 1, "Clear")).rejects.toThrow(/only after handlers may write/);
    expect(kb.getKey(1, 0, 0)).toBe(0x29);
  });

  it("changes the plan in a filter, with a warning", async () => {
    const { ext } = make(
      only({
        hook: "layer.clear",
        phase: "filter",
        run: (plan) => ({
          plan: (plan as { row?: number }[]).filter((w) => w.row !== 0),
          warnings: ["Row 0 stays."],
        }),
      }),
    );
    const { kb, said } = await connect(ext as CompatibleExtension<unknown>);
    await kb.setKey(1, 0, 0, 0x29);
    await kb.setKey(1, 1, 0, 0x29);
    await clearLayer(kb, 1, "Clear");
    expect(kb.getKey(1, 0, 0)).toBe(0x29);
    expect(kb.getKey(1, 1, 0)).not.toBe(0x29);
    expect(said).toEqual(["info Notes: Row 0 stays."]);
  });

  it("a failing after hook takes the whole operation back", async () => {
    const { ext } = make(
      only({
        hook: "layer.swap",
        phase: "after",
        run: async (_e, ctx) => {
          await ctx.keymap.set(0, 0, 0, 0x2c);
          throw new Error("no room");
        },
      }),
    );
    const { kb } = await connect(ext as CompatibleExtension<unknown>);
    await kb.setKey(1, 0, 0, 0x29);
    const before = kb.getKey(0, 0, 0);
    await expect(swapLayers(kb, 1, 2, "Swap")).rejects.toThrow("Notes failed: no room");
    expect([kb.getKey(0, 0, 0), kb.getKey(1, 0, 0)]).toEqual([before, 0x29]);
  });

  it("runs scheduled tasks and hears changes until it is turned off", async () => {
    let ticks = 0;
    let changes = 0;
    const { ext } = make(
      keyNotes({
        async probe(ctx) {
          ctx.schedule.every(1, () => void ticks++, { name: "tick" });
          ctx.onChange(() => void changes++);
          return {};
        },
        decorations: undefined,
        hooks: [],
      }),
    );
    const { kb, ext: e } = await connect(ext as CompatibleExtension<unknown>);
    await until(() => ticks > 2);
    const heard = changes;
    await kb.setKey(0, 0, 0, 0x2c);
    await until(() => changes > heard);

    await kb.setExtensionEnabled(e, false);
    await new Promise((r) => setTimeout(r, 20));
    const stopped = [ticks, changes];
    await kb.setKey(0, 0, 0, 0x2d);
    await new Promise((r) => setTimeout(r, 30));
    expect([ticks, changes]).toEqual(stopped);
    expect(kb.scheduler.stats()).toEqual([]);
  });

  it("points at part of the screen, parses keycodes and sees the board", async () => {
    const seen: unknown[] = [];
    const { ext } = make(
      keyNotes({
        async probe(ctx) {
          seen.push(await ctx.keycodes.parse("KC_A"), await ctx.keycodes.name(4));
          seen.push(ctx.board.layers, ctx.board.macroMemory, ctx.board.capabilities);
          ctx.ui.overlay({ anchor: "keymap.board", title: "Look here" });
          return {};
        },
        decorations: undefined,
      }),
    );
    const { kb, ext: e } = await connect(ext as CompatibleExtension<unknown>);
    expect(seen).toEqual([4, "KC_A", 3, kb.macroMemory, kb.capabilities]);
    await until(() => kb.overlays.length === 1);
    expect(kb.overlays[0].title).toContain("Look here");
    await kb.setExtensionEnabled(e, false);
    expect(kb.overlays).toEqual([]);
  });
});

describe("a loaded extension that misbehaves", () => {
  it("can't pass off something else as a plan", async () => {
    for (const bad of [null, [{ kind: "key", row: 0, col: 0, from: 0, to: 0x10000 }], [{ row: 0 }], "x"]) {
      const { ext } = loaded(only({ hook: "layer.clear", phase: "filter", run: () => bad }));
      const { kb } = await connect(ext as unknown as CompatibleExtension<unknown>);
      await kb.setKey(1, 0, 0, 0x29);
      await expect(clearLayer(kb, 1, "Clear")).rejects.toThrow("Notes gave back a plan that isn't one.");
      expect(kb.getKey(1, 0, 0)).toBe(0x29);
    }
  });

  it("is stopped when a hook never answers, and doesn't hold up the next operation", async () => {
    const { ext } = loaded(
      only({ hook: "layer.clear", phase: "before", run: () => new Promise(() => undefined) }),
    );
    const { kb, said } = await connect(ext as unknown as CompatibleExtension<unknown>);
    await kb.setKey(1, 0, 0, 0x29);
    await expect(clearLayer(kb, 1, "Clear")).rejects.toThrow("didn't answer within 5 seconds");
    expect(said).toEqual([expect.stringMatching(/^error Notes stopped working/)]);
    await clearLayer(kb, 1, "Clear");
    expect(kb.getKey(1, 0, 0)).not.toBe(0x29);
  }, 10_000);

  it("only marks keys the board has, with short plain text", async () => {
    const { ext } = loaded(
      keyNotes({
        decorations: {
          keycap: ({ row, col }) =>
            row === 0 && col === 0 ? ({ dot: "yes", title: "x".repeat(999), html: "<b>" } as never) : null,
        },
      }),
    );
    const { kb } = await connect(ext as unknown as CompatibleExtension<unknown>);
    const run = () => kb.extension(ext as KeyboardExtension<CoreRun>)!;
    await until(() => !!run().marks.keycap["0,0,0"]);
    expect(run().marks.keycap["0,0,0"]).toEqual({ dot: false, title: "x".repeat(200) });
  });
});
