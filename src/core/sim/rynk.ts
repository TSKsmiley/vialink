// SPDX-License-Identifier: GPL-2.0-or-later
// A Rynk keyboard for tests and the demo, answering the way RMK's host service
// does (rmk-types 0.4.0 commands, rynk 0.3.0's loopback test): a keymap,
// encoders, combos, morses, a macro buffer, behaviour settings, a layout blob
// and the lock. It speaks the byte stream directly (a RynkLink), so frames
// pass through the real COBS and postcard code on both sides.
// Simplifications: replies come back in order on the next microtask; `busy`
// makes the next N requests answer Busy; writes need an unlock only when
// `writeRequiresUnlock` is set, and the unlock completes on the first poll
// once `holding` names every unlock key.

import type { RynkLink } from "../rynk/client.ts";
import { Deframer, encodeFrame, type Frame } from "../rynk/cobs.ts";
import {
  Cmd,
  PROTOCOL_VERSION,
  readBehaviorConfig,
  readCombo,
  readEncoderAction,
  readEncoderRequest,
  readIndexed,
  readKeyActions,
  readKeymapStart,
  readKeyPosition,
  readMorse,
  readSetKeyRequest,
  readSetMacroRequest,
  writeBehaviorConfig,
  writeCapabilities,
  writeCombo,
  writeEncoderAction,
  writeKeyAction,
  writeLayoutChunk,
  writeLockStatus,
  writeMorse,
  writeProtocolVersion,
  writeReply,
  writeDeviceInfo,
  type BehaviorConfig,
  type Combo,
  type DeviceCapabilities,
  type EncoderAction,
  type KeyAction,
  type Morse,
  type ProtocolVersion,
  type RynkErrorCode,
} from "../rynk/messages.ts";
import { decode, encode, Reader, type Writer } from "../rynk/postcard.ts";

export interface SimRynkOptions {
  layers?: number;
  rows?: number;
  cols?: number;
  encoders?: number;
  version?: ProtocolVersion;
  bulk?: boolean;
  maxPayloadSize?: number;
  maxBulkKeys?: number;
  layoutBlob?: Uint8Array;
  unlockKeys?: [number, number][];
  writeRequiresUnlock?: boolean;
}

const GATED_ALWAYS = new Set<number>([Cmd.BootloaderJump, Cmd.StorageReset, Cmd.GetMatrixState]);
const WRITES = new Set<number>([
  Cmd.SetKeyAction,
  Cmd.SetKeymapBulk,
  Cmd.SetDefaultLayer,
  Cmd.SetEncoderAction,
  Cmd.SetMacro,
  Cmd.SetCombo,
  Cmd.SetMorse,
  Cmd.SetBehaviorConfig,
]);

export class SimulatedRynkKeyboard implements RynkLink {
  readonly capabilities: DeviceCapabilities;
  readonly version: ProtocolVersion;
  /** [layer][row][col] */
  keymap: KeyAction[][][];
  encoders: EncoderAction[][];
  combos: Combo[];
  morses: Morse[];
  macros: Uint8Array;
  behavior: BehaviorConfig = {
    comboTimeoutMs: 50,
    oneshotTimeoutMs: 500,
    tapIntervalMs: 200,
    tapCapslockIntervalMs: 20,
    morseDefaultProfile: 0n,
    morsePriorIdleTimeMs: 120,
  };
  defaultLayer = 0;
  currentLayer = 0;
  layoutBlob: Uint8Array;
  locked: boolean;
  readonly unlockKeys: [number, number][];
  /** Unlock keys the user is holding now. */
  holding: [number, number][] = [];
  readonly writeRequiresUnlock: boolean;
  /** Answer this many of the next requests with Busy. */
  busy = 0;
  /** Every request frame received, decoded. */
  readonly requests: Frame[] = [];

  private readonly deframer = new Deframer();
  private readonly dataListeners = new Set<(chunk: Uint8Array) => void>();
  private readonly disconnectListeners = new Set<() => void>();

  constructor(options: SimRynkOptions = {}) {
    const layers = options.layers ?? 2;
    const rows = options.rows ?? 2;
    const cols = options.cols ?? 3;
    const encoders = options.encoders ?? 0;
    this.version = options.version ?? PROTOCOL_VERSION;
    this.capabilities = {
      numLayers: layers,
      numRows: rows,
      numCols: cols,
      numEncoders: encoders,
      maxCombos: 4,
      maxComboKeys: 4,
      macroSpaceSize: 64,
      maxMorse: 4,
      maxPatternsPerKey: 8,
      maxForks: 0,
      storageEnabled: true,
      lightingEnabled: false,
      isSplit: false,
      numSplitPeripherals: 0,
      bleEnabled: true,
      numBleProfiles: 3,
      maxPayloadSize: options.maxPayloadSize ?? 64,
      maxBulkKeys: options.maxBulkKeys ?? 4,
      maxBulkItems: 2,
      macroChunkSize: 16,
      bulkTransferSupported: options.bulk ?? true,
    };
    this.keymap = Array.from({ length: layers }, () =>
      Array.from({ length: rows }, () => Array.from({ length: cols }, (): KeyAction => ({ type: "No" }))),
    );
    this.encoders = Array.from({ length: encoders }, () =>
      Array.from({ length: layers }, () => ({
        clockwise: { type: "No" },
        counterClockwise: { type: "No" },
      })),
    );
    this.combos = Array.from({ length: 4 }, () => ({ actions: [], output: { type: "No" }, layer: null }));
    this.morses = Array.from({ length: 4 }, () => ({ profile: 0n, actions: [] }));
    this.macros = new Uint8Array(64);
    this.layoutBlob = options.layoutBlob ?? new Uint8Array();
    this.unlockKeys = options.unlockKeys ?? [];
    this.locked = true;
    this.writeRequiresUnlock = options.writeRequiresUnlock ?? false;
  }

  // ── RynkLink ──

  async write(data: Uint8Array): Promise<void> {
    for (const frame of this.deframer.push(data)) {
      this.requests.push(frame);
      const reply = this.handle(frame);
      if (reply) queueMicrotask(() => this.emit(encodeFrame(frame.cmd, frame.seq, reply)));
    }
  }

  onData(cb: (chunk: Uint8Array) => void): () => void {
    this.dataListeners.add(cb);
    return () => this.dataListeners.delete(cb);
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb);
    return () => this.disconnectListeners.delete(cb);
  }

  async close(): Promise<void> {}

  // ── Test controls ──

  /** Pushes a topic, as the firmware does on a layer change. */
  topic(cmd: number, payload: Uint8Array): void {
    this.emit(encodeFrame(cmd, 0, payload));
  }

  unplug(): void {
    for (const cb of this.disconnectListeners) cb();
  }

  // ── internals ──

  private emit(bytes: Uint8Array): void {
    for (const cb of this.dataListeners) cb(bytes);
  }

  private handle(frame: Frame): Uint8Array | null {
    const ok = <T>(write: (w: Writer, v: T) => void, value: T) =>
      encode(writeReply(write), { ok: true, value });
    const unit = encode(
      writeReply(() => undefined),
      { ok: true, value: undefined },
    );
    const err = (error: RynkErrorCode) =>
      encode(
        writeReply(() => undefined),
        { ok: false, error },
      );
    if (this.busy > 0) {
      this.busy--;
      return err("Busy");
    }
    const gated = GATED_ALWAYS.has(frame.cmd) || (this.writeRequiresUnlock && WRITES.has(frame.cmd));
    if (gated && this.locked) return err("Locked");
    const caps = this.capabilities;
    const r = new Reader(frame.payload);
    const inRange = (layer: number, row: number, col: number) =>
      layer < caps.numLayers && row < caps.numRows && col < caps.numCols;
    try {
      switch (frame.cmd) {
        case Cmd.GetVersion:
          return ok(writeProtocolVersion, this.version);
        case Cmd.GetCapabilities:
          return ok(writeCapabilities, caps);
        case Cmd.GetDeviceInfo:
          return ok(writeDeviceInfo, {
            rmkVersion: { major: 0, minor: 9, patch: 0 },
            vendorId: 0x4c4b,
            productId: 0x4643,
            manufacturer: "RMK",
            productName: "Rynk test board",
            serialNumber: "rynk:0001",
          });
        case Cmd.GetLockStatus:
          return ok(writeLockStatus, this.lockStatus(false));
        case Cmd.UnlockPoll: {
          const held = this.unlockKeys.every(([row, col]) =>
            this.holding.some(([r2, c2]) => r2 === row && c2 === col),
          );
          if (held && this.unlockKeys.length > 0) this.locked = false;
          return ok(writeLockStatus, this.lockStatus(this.locked));
        }
        case Cmd.Lock:
          this.locked = true;
          return unit;
        case Cmd.GetLayout: {
          const offset = r.u32();
          return ok(writeLayoutChunk, {
            totalLen: this.layoutBlob.length,
            bytes: this.layoutBlob.subarray(offset, offset + 244),
          });
        }
        case Cmd.GetKeyAction: {
          const p = readKeyPosition(r);
          if (!inRange(p.layer, p.row, p.col)) return err("Invalid");
          return ok(writeKeyAction, this.keymap[p.layer][p.row][p.col]);
        }
        case Cmd.SetKeyAction: {
          const { position: p, action } = readSetKeyRequest(r);
          if (!inRange(p.layer, p.row, p.col)) return err("Invalid");
          this.keymap[p.layer][p.row][p.col] = action;
          return unit;
        }
        case Cmd.GetKeymapBulk: {
          if (!caps.bulkTransferSupported) return err("UnknownCmd");
          const s = readKeymapStart(r);
          const flat = this.keymap.flat(2);
          const start = (s.layer * caps.numRows + s.startRow) * caps.numCols + s.startCol;
          if (start >= flat.length) return err("Invalid");
          return ok(
            (w, a: KeyAction[]) => w.seq(a, writeKeyAction),
            flat.slice(start, start + caps.maxBulkKeys),
          );
        }
        case Cmd.SetKeymapBulk: {
          if (!caps.bulkTransferSupported) return err("UnknownCmd");
          const s = readKeymapStart(r);
          const actions = readKeyActions(r);
          let index = (s.layer * caps.numRows + s.startRow) * caps.numCols + s.startCol;
          if (index + actions.length > this.keymap.flat(2).length) return err("Invalid");
          for (const a of actions) {
            const layer = Math.floor(index / (caps.numRows * caps.numCols));
            const row = Math.floor(index / caps.numCols) % caps.numRows;
            this.keymap[layer][row][index % caps.numCols] = a;
            index++;
          }
          return unit;
        }
        case Cmd.GetDefaultLayer:
          return ok((w, v: number) => w.u8(v), this.defaultLayer);
        case Cmd.SetDefaultLayer:
          this.defaultLayer = r.u8();
          return unit;
        case Cmd.GetCurrentLayer:
          return ok((w, v: number) => w.u8(v), this.currentLayer);
        case Cmd.GetEncoderAction: {
          const e = readEncoderRequest(r);
          const action = this.encoders[e.encoderId]?.[e.layer];
          return action ? ok(writeEncoderAction, action) : err("Invalid");
        }
        case Cmd.SetEncoderAction: {
          const e = readEncoderRequest(r);
          const action = readEncoderAction(r);
          if (!this.encoders[e.encoderId]?.[e.layer]) return err("Invalid");
          this.encoders[e.encoderId][e.layer] = action;
          return unit;
        }
        case Cmd.GetCombo: {
          const combo = this.combos[r.u8()];
          return combo ? ok(writeCombo, combo) : err("Invalid");
        }
        case Cmd.SetCombo: {
          const { index, config } = readIndexed(readCombo)(r);
          if (index >= this.combos.length) return err("Invalid");
          this.combos[index] = config;
          return unit;
        }
        case Cmd.GetMorse: {
          const morse = this.morses[r.u8()];
          return morse ? ok(writeMorse, morse) : err("Invalid");
        }
        case Cmd.SetMorse: {
          const { index, config } = readIndexed(readMorse)(r);
          if (index >= this.morses.length) return err("Invalid");
          this.morses[index] = config;
          return unit;
        }
        case Cmd.GetMacro: {
          const offset = r.u16();
          return ok(
            (w, b: Uint8Array) => w.bytes(b),
            this.macros.subarray(offset, offset + caps.macroChunkSize),
          );
        }
        case Cmd.SetMacro: {
          const { offset, data } = readSetMacroRequest(r);
          if (offset + data.length > this.macros.length) return err("Invalid");
          this.macros.set(data, offset);
          return unit;
        }
        case Cmd.GetBehaviorConfig:
          return ok(writeBehaviorConfig, this.behavior);
        case Cmd.SetBehaviorConfig:
          this.behavior = decode(readBehaviorConfig, frame.payload);
          return unit;
        case Cmd.Reboot:
        case Cmd.BootloaderJump:
        case Cmd.StorageReset:
          return unit;
        default:
          return err("UnknownCmd");
      }
    } catch {
      return err("Malformed");
    }
  }

  private lockStatus(unlocking: boolean) {
    return {
      locked: this.locked,
      unlocking,
      remainingKeys: this.unlockKeys.filter(
        ([row, col]) => !this.holding.some(([r2, c2]) => r2 === row && c2 === col),
      ).length,
      keyPositions: this.unlockKeys,
    };
  }
}
