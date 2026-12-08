// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from "vitest";
import { DeviceDisconnectedError } from "../transport/types.ts";
import { SimulatedRynkKeyboard } from "../sim/rynk.ts";
import { RynkHidLink, RynkRejectedError, type HidDeviceLike } from "./client.ts";
import { RynkDevice, RynkVersionError } from "./device.ts";
import { decodeLayoutBlob, encodeLayoutBlob, type LayoutInfo } from "./layout.ts";
import { Cmd, Topic, type KeyAction } from "./messages.ts";

const key = (usage: number): KeyAction => ({
  type: "Single",
  action: { type: "Key", key: { page: "hid", usage } },
});

describe("Rynk device", () => {
  it("connects with the version and capabilities, sent together", async () => {
    const sim = new SimulatedRynkKeyboard({ layers: 3, rows: 4, cols: 5 });
    const dev = await RynkDevice.connect(sim);
    expect(dev.version).toEqual({ major: 0, minor: 1 });
    expect(dev.capabilities).toMatchObject({ numLayers: 3, numRows: 4, numCols: 5 });
    expect(sim.requests.map((f) => [f.cmd, f.seq])).toEqual([
      [Cmd.GetVersion, 1],
      [Cmd.GetCapabilities, 2],
    ]);
    expect((await dev.deviceInfo()).productName).toBe("Rynk test board");
  });

  it("refuses another major protocol version but takes another minor one", async () => {
    await expect(
      RynkDevice.connect(new SimulatedRynkKeyboard({ version: { major: 1, minor: 0 } })),
    ).rejects.toThrow(RynkVersionError);
    const dev = await RynkDevice.connect(new SimulatedRynkKeyboard({ version: { major: 0, minor: 7 } }));
    expect(dev.version.minor).toBe(7);
  });

  it("reads the keymap in bulk pages across layers, and key by key without bulk", async () => {
    for (const bulk of [true, false]) {
      const sim = new SimulatedRynkKeyboard({ layers: 2, rows: 2, cols: 3, bulk, maxBulkKeys: 4 });
      sim.keymap[0][1][2] = key(0x04);
      sim.keymap[1][0][0] = { type: "Transparent" };
      const dev = await RynkDevice.connect(sim);
      const progress: number[] = [];
      const map = await dev.keymap((done) => progress.push(done));
      expect(map[0][1][2]).toEqual(key(0x04));
      expect(map[1][0][0]).toEqual({ type: "Transparent" });
      expect(map[1][1][2]).toEqual({ type: "No" });
      expect(progress).toEqual(bulk ? [4, 8, 12] : Array.from({ length: 12 }, (_, i) => i + 1));
    }
  });

  it("writes keys in bulk within the payload size, the bulk count and each layer", async () => {
    const sim = new SimulatedRynkKeyboard({
      layers: 2,
      rows: 2,
      cols: 3,
      maxPayloadSize: 20,
      maxBulkKeys: 4,
    });
    const dev = await RynkDevice.connect(sim);
    // Each key is 4 bytes and 8 go to the header, so three fit a payload.
    await dev.setKeys({ layer: 0, row: 1, col: 1 }, [4, 5, 6, 7, 8, 9, 10].map(key));
    expect(sim.keymap[0][1].slice(1)).toEqual([key(4), key(5)]);
    expect(sim.keymap[1].flat()).toEqual([6, 7, 8, 9, 10].map(key).concat({ type: "No" }));
    const writes = sim.requests.filter((f) => f.cmd === Cmd.SetKeymapBulk);
    // Two keys to the end of layer 0, three that fill a payload, then the last two.
    expect(writes.map((f) => f.payload.slice(0, 4))).toEqual([
      Uint8Array.of(0, 1, 1, 2),
      Uint8Array.of(1, 0, 0, 3),
      Uint8Array.of(1, 1, 0, 2),
    ]);
  });

  it("reads the layout blob page by page and decodes it", async () => {
    const info: LayoutInfo = {
      defaultVariant: 0,
      variants: [
        {
          name: "default",
          keys: Array.from({ length: 60 }, (_, i) => ({
            row: Math.floor(i / 12),
            col: i % 12,
            rect: { x: i % 12, y: Math.floor(i / 12), w: 1, h: 1 },
            r: i === 59 ? 15 : 0,
            rect2: i === 13 ? { x: 0.25, y: 0, w: 1.25, h: 2 } : null,
            pivot: i === 59 ? { deg: 15, px: 11, py: 4 } : null,
          })),
          encoders: [{ id: 0, x: 12.5, y: 0.5, pivot: null }],
        },
      ],
    };
    // A random name keeps the blob from compressing below three 244-byte pages.
    const noise = Array.from(crypto.getRandomValues(new Uint8Array(400)), (b) =>
      b.toString(16).padStart(2, "0"),
    );
    info.variants.push({ name: noise.join(""), keys: [], encoders: [] });
    const blob = await encodeLayoutBlob(info);
    expect(blob.length).toBeGreaterThan(488);
    const sim = new SimulatedRynkKeyboard({ layoutBlob: blob });
    const dev = await RynkDevice.connect(sim);
    const read = await dev.layoutBlob();
    expect(read).toEqual(blob);
    expect(await decodeLayoutBlob(read)).toEqual(info);
    expect(await decodeLayoutBlob(new Uint8Array())).toBeNull();
  });

  it("names the error the keyboard answers with, and unlocks with the keys held", async () => {
    const sim = new SimulatedRynkKeyboard({
      unlockKeys: [
        [0, 0],
        [1, 2],
      ],
      writeRequiresUnlock: true,
    });
    const dev = await RynkDevice.connect(sim);
    const err = await dev.setKeyAction({ layer: 0, row: 0, col: 0 }, key(4)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RynkRejectedError);
    expect((err as RynkRejectedError).code).toBe("Locked");
    expect(await dev.lockStatus()).toMatchObject({ locked: true, remainingKeys: 2 });

    sim.holding = [[0, 0]];
    expect(await dev.unlockPoll()).toMatchObject({ locked: true, unlocking: true, remainingKeys: 1 });
    sim.holding = [
      [0, 0],
      [1, 2],
    ];
    expect((await dev.unlockPoll()).locked).toBe(false);
    await dev.setKeyAction({ layer: 0, row: 0, col: 0 }, key(4));
    expect(sim.keymap[0][0][0]).toEqual(key(4));
    await expect(dev.keyAction({ layer: 9, row: 0, col: 0 })).rejects.toThrow(/Invalid/);
  });

  it("retries a request the keyboard answers with Busy", async () => {
    const sim = new SimulatedRynkKeyboard();
    const dev = await RynkDevice.connect(sim);
    sim.busy = 2;
    expect(await dev.currentLayer()).toBe(0);
    sim.busy = 4;
    await expect(dev.currentLayer()).rejects.toThrow(/Busy/);
  });

  it("hands topics to listeners and fails requests on an unplug", async () => {
    const sim = new SimulatedRynkKeyboard();
    const dev = await RynkDevice.connect(sim);
    const topics: [number, number][] = [];
    dev.client.onTopic((cmd, payload) => topics.push([cmd, payload[0]]));
    sim.topic(Topic.LayerChange, Uint8Array.of(2));
    expect(topics).toEqual([[Topic.LayerChange, 2]]);

    const pending = dev.currentLayer();
    sim.unplug();
    await expect(pending).rejects.toThrow(DeviceDisconnectedError);
  });

  it("round-trips combos, morses, macros and behaviour settings", async () => {
    const sim = new SimulatedRynkKeyboard();
    const dev = await RynkDevice.connect(sim);
    const combo = { actions: [key(4), key(5)], output: key(0x29), layer: null };
    await dev.setCombo(1, combo);
    expect(await dev.combo(1)).toEqual(combo);
    const morse = {
      profile: 0n,
      actions: [[0b10, { type: "Key", key: { page: "hid", usage: 4 } }]] as never,
    };
    await dev.setMorse(0, morse);
    expect(await dev.morse(0)).toEqual(morse);
    const macros = Uint8Array.from({ length: 40 }, (_, i) => i + 1);
    await dev.setMacroBuffer(macros);
    expect((await dev.macroBuffer()).subarray(0, 40)).toEqual(macros);
    expect(sim.requests.filter((f) => f.cmd === Cmd.SetMacro)).toHaveLength(3);
    const behavior = { ...(await dev.behaviorConfig()), comboTimeoutMs: 80 };
    await dev.setBehaviorConfig(behavior);
    expect(sim.behavior.comboTimeoutMs).toBe(80);
  });
});

describe("Rynk over HID reports", () => {
  it("cuts frames into zero-padded 32-byte reports with report ID 0 and reads replies", async () => {
    const sim = new SimulatedRynkKeyboard({
      layers: 4,
      rows: 4,
      cols: 4,
      maxBulkKeys: 16,
      maxPayloadSize: 200,
    });
    const sent: { id: number; data: Uint8Array }[] = [];
    const listeners = new Set<(e: { data: DataView }) => void>();
    // Replies come back as 32-byte reports too.
    sim.onData((chunk) => {
      for (let i = 0; i < chunk.length; i += 32) {
        const report = new Uint8Array(32);
        report.set(chunk.subarray(i, i + 32));
        for (const l of listeners) l({ data: new DataView(report.buffer) });
      }
    });
    const device: HidDeviceLike = {
      opened: true,
      open: async () => undefined,
      close: async () => undefined,
      sendReport: async (id, data) => {
        const bytes = new Uint8Array(data as ArrayBuffer);
        sent.push({ id, data: bytes });
        await sim.write(bytes);
      },
      addEventListener: (_t, l) => listeners.add(l),
      removeEventListener: (_t, l) => listeners.delete(l),
    };
    const link = new RynkHidLink(device);
    // The sim must not see its own replies as input: route only device output to the link.
    const dev = await RynkDevice.connect({
      write: (d) => link.write(d),
      onData: (cb) => link.onData(cb),
      onDisconnect: (cb) => link.onDisconnect(cb),
      close: () => link.close(),
    });
    sim.keymap[3][3][3] = key(0x2c);
    const map = await dev.keymap();
    expect(map[3][3][3]).toEqual(key(0x2c));
    expect(sent.every((r) => r.id === 0 && r.data.length === 32)).toBe(true);
    // The first report starts with the sync byte.
    expect(sent[0].data[0]).toBe(0);
  });
});
