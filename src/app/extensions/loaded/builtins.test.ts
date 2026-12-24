// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later
// The real core parts of the built-in extensions, run through the sandbox
// runtime as if each had been loaded from a file: what they read from a
// keyboard, write to it and undo must be the same as in ViaLink's page. This is
// what keeps the loaded extensions' API good enough to write the built-in ones.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_EXTENSIONS } from "../../../core/extensions/index.ts";
import type { KeyboardExtension } from "../../../core/extensions/types.ts";
import { Keyboard } from "../../../core/keyboard.ts";
import { clearLayer } from "../../../core/layers.ts";
import { installAltRepeatKey } from "../../../core/sim/alt-repeat-key.ts";
import { installCombos } from "../../../core/sim/combos.ts";
import { installKeyOverrides } from "../../../core/sim/key-overrides.ts";
import { installLighting, simVialRgb } from "../../../core/sim/lighting.ts";
import { installMacroSimulator } from "../../../core/sim/macros.ts";
import { installQmkSettings } from "../../../core/sim/qmk-settings.ts";
import { SimulatedKeyboard } from "../../../core/sim/simulatedKeyboard.ts";
import { installTapDanceSimulator } from "../../../core/sim/tap-dance.ts";
import { RequestQueue } from "../../../core/transport/queue.ts";
import { hookHandlers, startCore, type CoreRun } from "./core.ts";
import type { ManifestInfo } from "./runtime.ts";
import { openHere } from "./testing.ts";

type State = Record<string, unknown>;

const KLOR = new Uint8Array(readFileSync(resolve(process.cwd(), "fixtures/definitions/klor.vial.json.xz")));

/** A keyboard with every feature the built-in extensions edit (as the demo's). */
async function connect(ext: KeyboardExtension<unknown>) {
  const sim = new SimulatedKeyboard({
    compressedDefinition: KLOR,
    rows: 8,
    cols: 6,
    layers: 4,
    encoderCount: 2,
    macroCount: 16,
    macroBufferSize: 1024,
    dynamic: { tapDance: 4, combo: 8, keyOverride: 4, altRepeatKey: 4, featureFlags: 0b11 },
    layerNames: ["Base", "Lower", "Raise", "Adjust"],
  });
  installMacroSimulator(sim, { count: 16, memory: 1024, contents: new TextEncoder().encode("Hello\0") });
  installTapDanceSimulator(sim, { count: 4, entries: [{ onTap: 0x29, onHold: 0x39 }] });
  installCombos(sim, { count: 8, entries: [[0x0d, 0x0e, 0, 0, 0x29]] });
  installKeyOverrides(sim, { count: 4 });
  installAltRepeatKey(sim, { count: 4 });
  installQmkSettings(sim);
  installLighting(sim, { vialrgb: simVialRgb() });
  sim.unlocked = true;
  await sim.open();
  const kb = await Keyboard.load(new RequestQueue(sim, { retryDelayMs: 0 }), { extensions: [ext] });
  running.push({ kb, ext });
  return { sim, kb };
}

const running: { kb: Keyboard; ext: KeyboardExtension<unknown> }[] = [];
afterEach(async () => {
  for (const { kb, ext } of running.splice(0)) await kb.setExtensionEnabled(ext, false);
});

/** `ext` with its core part in the sandbox runtime, as loaded.tsx makes one from a file. */
function asLoaded(ext: KeyboardExtension<unknown>): KeyboardExtension<unknown> {
  const info: Pick<ManifestInfo, "name" | "hooks" | "group"> = {
    name: ext.name,
    group: ext.group,
    hooks: (ext.hooks ?? []).map(({ hook, phase }) => ({ hook, phase })),
  };
  return {
    id: ext.id,
    name: ext.name,
    description: ext.description,
    group: ext.group,
    ...(ext.group === "nonstandard" && { commands: ext.commands, firmware: ext.firmware }),
    hooks: hookHandlers(info),
    probe: (ctx: Parameters<typeof startCore>[3]) =>
      startCore(openHere({ version: "1.0.0", ...ext }), info, "", ctx),
  } as KeyboardExtension<unknown>;
}

const find = (id: string) => BUILTIN_EXTENSIONS.find((e) => e.id === id)!;

/** Bytes as numbers: jsdom's Uint8Array isn't the one a message brings. */
const plain = (x: unknown): unknown => (ArrayBuffer.isView(x) ? [...(x as Uint8Array)] : x);

/** For each extension: what to compare, a change to make, and how to see that change. */
const CASES: Record<
  string,
  { reads: string[]; write?: { name: string; args: (state: State) => unknown[]; see: string } }
> = {
  "layer-names": { reads: ["names"], write: { name: "set", args: () => [1, "Nav"], see: "names" } },
  macros: {
    reads: ["buffer", "macros"],
    write: { name: "writeBuffer", args: () => [new TextEncoder().encode("Bye\0")], see: "buffer" },
  },
  "tap-dance": {
    reads: ["entries", "count"],
    write: {
      name: "set",
      args: () => [1, { onTap: 4, onHold: 5, onDoubleTap: 0, onTapHold: 0, tappingTerm: 200 }],
      see: "entries",
    },
  },
  combos: { reads: ["entries"], write: { name: "setKey", args: () => [0, 0, 4], see: "entries" } },
  "key-overrides": {
    reads: ["entries", "count"],
    write: {
      name: "set",
      args: (s) => [1, { ...(s.entries as object[])[1], trigger: 4, replacement: 5 }],
      see: "entries",
    },
  },
  "alt-repeat-key": {
    reads: ["entries", "count"],
    write: {
      name: "set",
      args: (s) => [1, { ...(s.entries as object[])[1], keycode: 4, altKeycode: 5 }],
      see: "entries",
    },
  },
  "qmk-settings": { reads: ["values", "qsids"], write: { name: "set", args: () => [7, 150], see: "values" } },
  lighting: { reads: ["vialrgb", "kinds"] },
  "layer-sharing": { reads: [] },
};

describe("the built-in extensions, run as loaded ones", () => {
  it("covers every built-in extension", () => {
    expect(Object.keys(CASES).sort()).toEqual(BUILTIN_EXTENSIONS.map((e) => e.id).sort());
  });

  it.each(Object.keys(CASES))("%s reads, writes and undoes the same", async (id) => {
    const ext = find(id);
    const here = await connect(ext);
    const there = await connect(asLoaded(ext));
    const state = here.kb.extension(ext) as State;
    const run = there.kb.extension(ext as KeyboardExtension<unknown>) as CoreRun;
    expect(there.kb.extensionStatus(id)).toEqual({ kind: "active" });
    expect(there.sim.requests).toEqual(here.sim.requests);

    const { reads, write } = CASES[id];
    for (const name of reads) expect(plain(await run.callState(name, [])), name).toEqual(plain(state[name]));
    if (!write) return;

    const see = async () => plain(await run.callState(write.see, []));
    const before = structuredClone(plain(state[write.see]));
    const args = write.args(state);
    await (state[write.name] as (...a: unknown[]) => Promise<void>).apply(state, args);
    await run.callState(write.name, args);
    expect(await see()).toEqual(plain(state[write.see]));
    expect(plain(state[write.see])).not.toEqual(before);
    expect(there.sim.requests).toEqual(here.sim.requests);

    expect(there.kb.history.nextUndo?.label).toBe(`${ext.name}: ${here.kb.history.nextUndo?.label}`);
    await there.kb.history.undo();
    expect(await see()).toEqual(before);
    await there.kb.history.redo();
    expect(await see()).toEqual(plain(state[write.see]));
  });

  it("layer names clears a layer's name with its keys, in one undo step", async () => {
    const { kb } = await connect(asLoaded(find("layer-names")));
    const run = kb.activeExtensions[0].state as CoreRun;
    await kb.setKey(1, 0, 1, 4);
    await clearLayer(kb, 1, "Clear layer 1");
    expect(await run.callState("get", [1])).toBe("");
    await kb.history.undo();
    expect(await run.callState("get", [1])).toBe("Lower");
    expect(kb.getKey(1, 0, 1)).toBe(4);
  });

  it("an undo step of an extension that has stopped is passed over, so older ones still undo", async () => {
    const ext = asLoaded(find("layer-names"));
    const { kb } = await connect(ext);
    const said: string[] = [];
    kb.notifyHandler = (_kind, message) => said.push(message);
    await kb.setKey(1, 0, 1, 4);
    await (kb.extension(ext) as CoreRun).callState("set", [1, "Nav"]);
    await kb.setExtensionEnabled(ext, false);
    await kb.history.undo();
    expect(said).toEqual([expect.stringMatching(/^Couldn't undo .*Nav.*has stopped\.$/)]);
    await kb.history.undo();
    expect(kb.getKey(1, 0, 1)).not.toBe(4);
  });

  it("sends nothing it didn't declare, and nothing at all without the permission", async () => {
    const sends = (group: "standard" | "compatible") =>
      asLoaded({
        ...find("tap-dance"),
        id: "test.sends",
        group,
        hooks: [],
        probe: async (ctx: Parameters<KeyboardExtension["probe"]>[0]) => ({
          send: (...bytes: number[]) =>
            (ctx as unknown as { device: { request(d: Uint8Array): Promise<Uint8Array> } }).device.request(
              new Uint8Array(bytes),
            ),
        }),
      } as unknown as KeyboardExtension<unknown>);
    const allowed = await connect(sends("standard"));
    const run = allowed.kb.activeExtensions[0].state as CoreRun;
    const sent = allowed.sim.requests.length;
    await expect(run.callState("send", [0x0b])).rejects.toThrow(/hasn't declared/);
    await expect(run.callState("send", [])).rejects.toThrow(/1 to 32 bytes/);
    expect(allowed.sim.requests).toHaveLength(sent);
    expect((plain(await run.callState("send", [0x01])) as number[])[0]).toBe(0x01);
    await expect(run.callState("constructor", [])).rejects.toThrow(/has no "constructor"/);

    const kept = await connect(sends("compatible"));
    await expect((kept.kb.activeExtensions[0].state as CoreRun).callState("send", [0x01])).rejects.toThrow();
  });
});
