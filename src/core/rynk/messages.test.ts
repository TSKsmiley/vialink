// SPDX-License-Identifier: GPL-2.0-or-later
// The Rynk codec against rmk-types 0.4.0's golden bytes (snapshots/
// wire_values.snap for payloads, wire_frames.snap for whole frames).
import { describe, expect, it } from "vitest";
import { cobsDecode, cobsEncode, Deframer, encodeFrame } from "./cobs.ts";
import {
  Cmd,
  readAction,
  readBehaviorConfig,
  readCapabilities,
  readCombo,
  readDeviceInfo,
  readKeyAction,
  readLayoutChunk,
  readLockStatus,
  readMorse,
  readReply,
  readUnit,
  Topic,
  writeAction,
  writeBehaviorConfig,
  writeCapabilities,
  writeCombo,
  writeDeviceInfo,
  writeEncoderAction,
  writeIndexed,
  writeKeyAction,
  writeKeyPosition,
  writeLayoutChunk,
  writeLockStatus,
  writeMorse,
  writeReply,
  writeSetKeyRequest,
  writeSetMacroRequest,
  writeUnit,
  MORSE_TAP,
  type Action,
  type DeviceCapabilities,
  type KeyAction,
} from "./messages.ts";
import { decode, encode, type Reader, type Writer } from "./postcard.ts";

const hex = (s: string) => Uint8Array.from(s.split(" ").map((b) => parseInt(b, 16)));
const A = { type: "Key", key: { page: "hid", usage: 0x04 } } as const satisfies Action;
const single = (action: Action): KeyAction => ({ type: "Single", action });

/** Encodes `value`, checks the bytes, and decodes them back to `value`. */
function golden<T>(
  write: (w: Writer, v: T) => void,
  read: ((r: Reader) => T) | null,
  value: T,
  bytes: string,
) {
  expect(encode(write, value)).toEqual(hex(bytes));
  if (read) expect(decode(read, hex(bytes))).toEqual(value);
}

describe("Rynk payloads (wire_values.snap)", () => {
  it("encodes actions", () => {
    const cases: [Action, string][] = [
      [{ type: "DefaultLayer", layer: 5 }, "08 05"],
      [A, "01 00 04"],
      [{ type: "KeyWithModifier", usage: 0x04, mods: 0x02 }, "03 04 02"],
      [{ type: "KeyboardControl", action: "Bootloader" }, "11 00"],
      [{ type: "LayerOff", layer: 3 }, "06 03"],
      [{ type: "LayerOn", layer: 1 }, "04 01"],
      [{ type: "LayerOnWithModifier", layer: 2, mods: 0x01 }, "05 02 01"],
      [{ type: "LayerToggle", layer: 4 }, "07 04"],
      [{ type: "LayerToggleOnly", layer: 6 }, "09 06"],
      [{ type: "Light", action: "RgbTog" }, "10 07"],
      [{ type: "Modifier", mods: 0x01 }, "02 01"],
      [{ type: "No" }, "00"],
      [{ type: "OneShotKey", usage: 0x05 }, "0f 05"],
      [{ type: "OneShotLayer", layer: 8 }, "0d 08"],
      [{ type: "OneShotModifier", mods: 0x04 }, "0e 04"],
      [{ type: "Special", key: "GraveEscape" }, "12 00"],
      [{ type: "TriLayerLower" }, "0a"],
      [{ type: "TriLayerUpper" }, "0b"],
      [{ type: "TriggerMacro", index: 7 }, "0c 07"],
      [{ type: "User", id: 9 }, "13 09"],
      [{ type: "Key", key: { page: "consumer", usage: 0xe9 } }, "01 01 12"],
      [{ type: "Key", key: { page: "system", usage: 0x82 } }, "01 02 02"],
    ];
    for (const [action, bytes] of cases) golden(writeAction, readAction, action, bytes);
  });

  it("encodes key actions", () => {
    golden(writeKeyAction, readKeyAction, { type: "Morse", index: 3 }, "05 03");
    golden(writeKeyAction, readKeyAction, { type: "No" }, "00");
    golden(writeKeyAction, readKeyAction, single(A), "02 01 00 04");
    golden(writeKeyAction, readKeyAction, { type: "Tap", action: { type: "No" } }, "03 00");
    golden(
      writeKeyAction,
      readKeyAction,
      { type: "TapHold", tap: A, hold: { type: "LayerOn", layer: 3 }, profile: 0xff },
      "04 01 00 04 04 03 ff",
    );
    golden(writeKeyAction, readKeyAction, { type: "Transparent" }, "01");
    golden(
      writeEncoderAction,
      null,
      { clockwise: { type: "Morse", index: 3 }, counterClockwise: { type: "No" } },
      "05 03 00",
    );
  });

  it("encodes device and lock messages", () => {
    const caps: DeviceCapabilities = {
      numLayers: 1,
      numRows: 2,
      numCols: 3,
      numEncoders: 4,
      maxCombos: 5,
      maxComboKeys: 6,
      macroSpaceSize: 7,
      maxMorse: 8,
      maxPatternsPerKey: 9,
      maxForks: 10,
      storageEnabled: true,
      lightingEnabled: false,
      isSplit: true,
      numSplitPeripherals: 11,
      bleEnabled: false,
      numBleProfiles: 12,
      maxPayloadSize: 13,
      maxBulkKeys: 14,
      maxBulkItems: 15,
      macroChunkSize: 16,
      bulkTransferSupported: true,
    };
    golden(
      writeCapabilities,
      readCapabilities,
      caps,
      "01 02 03 04 05 06 07 08 09 0a 01 00 01 0b 00 0c 0d 0e 0f 10 01",
    );
    golden(
      writeDeviceInfo,
      readDeviceInfo,
      {
        rmkVersion: { major: 1, minor: 2, patch: 3 },
        vendorId: 4,
        productId: 5,
        manufacturer: "RMK",
        productName: "RMK Keyboard",
        serialNumber: "rynk:0001",
      },
      "01 02 03 04 05 03 52 4d 4b 0c 52 4d 4b 20 4b 65 79 62 6f 61 72 64 09 72 79 6e 6b 3a 30 30 30 31",
    );
    golden(
      writeLockStatus,
      readLockStatus,
      {
        locked: true,
        unlocking: false,
        remainingKeys: 2,
        keyPositions: [
          [1, 2],
          [3, 4],
        ],
      },
      "01 00 02 02 01 02 03 04",
    );
    golden(writeLayoutChunk, readLayoutChunk, { totalLen: 300, bytes: hex("0a 0b 0c") }, "ac 02 03 0a 0b 0c");
    golden(writeKeyPosition, null, { layer: 0, row: 5, col: 13 }, "00 05 0d");
    golden(
      writeSetKeyRequest,
      null,
      { position: { layer: 0, row: 5, col: 13 }, action: { type: "Morse", index: 7 } },
      "00 05 0d 05 07",
    );
  });

  it("encodes combos, morse, macros and behaviour settings", () => {
    const combo = { actions: [single(A)], output: { type: "Morse", index: 1 } as KeyAction, layer: 2 };
    golden(writeCombo, readCombo, combo, "01 02 01 00 04 05 01 01 02");
    golden(writeIndexed(writeCombo), null, { index: 3, config: combo }, "03 01 02 01 00 04 05 01 01 02");
    golden(writeMorse, readMorse, { profile: 0n, actions: [[MORSE_TAP, A]] }, "00 01 02 01 00 04");
    golden(writeSetMacroRequest, null, { offset: 2, data: hex("01 02 03") }, "02 03 01 02 03");
    golden(
      writeBehaviorConfig,
      readBehaviorConfig,
      {
        comboTimeoutMs: 50,
        oneshotTimeoutMs: 60,
        tapIntervalMs: 70,
        tapCapslockIntervalMs: 80,
        morseDefaultProfile: decode((r) => r.u64(), hex("da 80 a6 86 e8 8d 08")),
        morsePriorIdleTimeMs: 120,
      },
      "32 3c 46 50 da 80 a6 86 e8 8d 08 78",
    );
  });

  it("wraps replies in Result", () => {
    golden(writeReply(writeUnit), readReply(readUnit), { ok: true, value: undefined }, "00");
    golden(writeReply(writeUnit), readReply(readUnit), { ok: false, error: "StorageFault" }, "01 02");
  });
});

describe("Rynk frames (wire_frames.snap)", () => {
  const frame = (cmd: number, seq: number, payload = "") =>
    encodeFrame(cmd, seq, payload ? hex(payload) : new Uint8Array());

  it("frames requests, replies and topics", () => {
    expect(frame(Cmd.GetVersion, 1)).toEqual(hex("02 01 02 01 00"));
    expect(frame(Cmd.GetVersion, 1, "00 00 01")).toEqual(hex("02 01 02 01 01 02 01 00"));
    expect(frame(Cmd.GetKeyAction, 1, "00 05 0d")).toEqual(hex("04 01 01 01 03 05 0d 00"));
    expect(frame(Cmd.SetKeyAction, 1, "01 05")).toEqual(hex("06 02 01 01 01 05 00"));
    expect(frame(Cmd.GetLayout, 1, "80 02")).toEqual(hex("02 09 04 01 80 02 00"));
    expect(frame(Topic.LayerChange, 0, "03")).toEqual(hex("03 01 80 02 03 00"));
  });

  it("deframes a stream cut into zero-padded 32-byte reports", () => {
    const wire = [
      frame(Cmd.GetCapabilities, 2, "00 01 02 03 04 05 06 07 08 09 0a 01 00 01 0b 00 0c 0d 0e 0f 10 01"),
      frame(Topic.LayerChange, 0, "03"),
      frame(Cmd.GetVersion, 1, "00 00 01"),
    ];
    const stream = Uint8Array.from(wire.flatMap((f) => [...f]));
    const reports: Uint8Array[] = [];
    for (let i = 0; i < stream.length; i += 32) {
      const r = new Uint8Array(32);
      r.set(stream.slice(i, i + 32));
      reports.push(r);
    }
    const d = new Deframer();
    const frames = reports.flatMap((r) => d.push(r));
    expect(frames.map((f) => [f.cmd, f.seq])).toEqual([
      [Cmd.GetCapabilities, 2],
      [Topic.LayerChange, 0],
      [Cmd.GetVersion, 1],
    ]);
    expect(decode(readReply(readCapabilities), frames[0].payload)).toMatchObject({
      ok: true,
      value: { numLayers: 1, bulkTransferSupported: true },
    });
  });

  it("round-trips COBS across 254-byte runs", () => {
    for (const n of [0, 1, 253, 254, 255, 600]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i % 7 === 3 ? 0 : (i % 250) + 1));
      const enc = cobsEncode(data);
      expect(enc.at(-1)).toBe(0);
      expect(enc.slice(0, -1).includes(0)).toBe(false);
      expect(cobsDecode(enc.slice(0, -1))).toEqual(data);
    }
  });
});
