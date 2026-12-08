// SPDX-License-Identifier: GPL-2.0-or-later
// A connected Rynk keyboard: the handshake and typed commands, after rynk
// 0.3.0's device.rs and api.rs. connect() asks for the protocol version and
// the capabilities together; a major version other than this port's is
// refused (a minor difference is accepted, as rynk does). Keymap bulk reads
// walk the keymap layer by layer, row by row, from a start position, each
// page as many keys as fit; writes are packed up to the keyboard's largest
// payload. Deviations: a keyboard without bulk transfer is read key by key,
// and a bulk write also stops at max_bulk_keys and at the end of a layer, so
// it does not rely on the firmware carrying a write over into the next layer.

import { RynkClient, RynkProtocolError, type RynkClientOptions, type RynkLink } from "./client.ts";
import {
  Cmd,
  PROTOCOL_VERSION,
  readBehaviorConfig,
  readCapabilities,
  readCombo,
  readDeviceInfo,
  readEncoderAction,
  readKeyAction,
  readKeyActions,
  readLayoutChunk,
  readLockStatus,
  readMorse,
  readProtocolVersion,
  readUnit,
  writeBehaviorConfig,
  writeCombo,
  writeEncoderAction,
  writeEncoderRequest,
  writeIndexed,
  writeKeyAction,
  writeKeymapStart,
  writeKeyPosition,
  writeMorse,
  writeSetKeyRequest,
  writeSetMacroRequest,
  writeStorageResetMode,
  writeUnit,
  type BehaviorConfig,
  type Combo,
  type DeviceCapabilities,
  type DeviceInfo,
  type EncoderAction,
  type KeyAction,
  type KeyPosition,
  type LockStatus,
  type Morse,
  type ProtocolVersion,
  type StorageResetMode,
} from "./messages.ts";
import { encode, type Reader, type Writer } from "./postcard.ts";

export class RynkVersionError extends Error {
  readonly version: ProtocolVersion;

  constructor(version: ProtocolVersion) {
    super(
      `This keyboard speaks Rynk ${version.major}.${version.minor}; ViaLink knows ${PROTOCOL_VERSION.major}.${PROTOCOL_VERSION.minor}. RMK and ViaLink versions have to match while Rynk is experimental.`,
    );
    this.name = "RynkVersionError";
    this.version = version;
  }
}

/** rynk refuses layout blobs larger than this. */
const MAX_LAYOUT_BLOB = 64 * 1024;

const u8 = (w: Writer, v: number) => w.u8(v);
const u16 = (w: Writer, v: number) => w.u16(v);
const u32 = (w: Writer, v: number) => w.u32(v);
const readU8 = (r: Reader) => r.u8();

export class RynkDevice {
  readonly client: RynkClient;
  readonly version: ProtocolVersion;
  readonly capabilities: DeviceCapabilities;

  private constructor(client: RynkClient, version: ProtocolVersion, capabilities: DeviceCapabilities) {
    this.client = client;
    this.version = version;
    this.capabilities = capabilities;
    client.maxPayloadSize = capabilities.maxPayloadSize;
  }

  static async connect(link: RynkLink, options: RynkClientOptions = {}): Promise<RynkDevice> {
    const client = new RynkClient(link, options);
    const [version, caps] = await Promise.allSettled([
      client.call(Cmd.GetVersion, writeUnit, undefined, readProtocolVersion),
      client.call(Cmd.GetCapabilities, writeUnit, undefined, readCapabilities),
    ]);
    if (version.status === "rejected") throw version.reason;
    if (version.value.major !== PROTOCOL_VERSION.major) throw new RynkVersionError(version.value);
    if (caps.status === "rejected") throw caps.reason;
    return new RynkDevice(client, version.value, caps.value);
  }

  get keyCount(): number {
    const c = this.capabilities;
    return c.numLayers * c.numRows * c.numCols;
  }

  close(): Promise<void> {
    return this.client.close();
  }

  // ── Device ──

  deviceInfo(): Promise<DeviceInfo> {
    return this.client.call(Cmd.GetDeviceInfo, writeUnit, undefined, readDeviceInfo);
  }

  lockStatus(): Promise<LockStatus> {
    return this.client.call(Cmd.GetLockStatus, writeUnit, undefined, readLockStatus);
  }

  /** Arms or refreshes an unlock; call it while the user holds the keys it names. */
  unlockPoll(): Promise<LockStatus> {
    return this.client.call(Cmd.UnlockPoll, writeUnit, undefined, readLockStatus);
  }

  lock(): Promise<void> {
    return this.client.call(Cmd.Lock, writeUnit, undefined, readUnit);
  }

  reboot(): Promise<void> {
    return this.client.call(Cmd.Reboot, writeUnit, undefined, readUnit);
  }

  bootloaderJump(): Promise<void> {
    return this.client.call(Cmd.BootloaderJump, writeUnit, undefined, readUnit);
  }

  storageReset(mode: StorageResetMode): Promise<void> {
    return this.client.call(Cmd.StorageReset, writeStorageResetMode, mode, readUnit);
  }

  /** The compressed layout blob (see layout.ts); empty when the firmware has no [layout]. */
  async layoutBlob(): Promise<Uint8Array> {
    const first = await this.client.call(Cmd.GetLayout, u32, 0, readLayoutChunk);
    if (first.totalLen > MAX_LAYOUT_BLOB) {
      throw new RynkProtocolError(`the keyboard's layout is ${first.totalLen} bytes, more than 64 KiB`);
    }
    const blob = new Uint8Array(first.totalLen);
    blob.set(first.bytes.subarray(0, first.totalLen));
    let offset = first.bytes.length;
    while (offset < first.totalLen) {
      const chunk = await this.client.call(Cmd.GetLayout, u32, offset, readLayoutChunk);
      if (chunk.bytes.length === 0) throw new RynkProtocolError("the layout ended early");
      blob.set(chunk.bytes.subarray(0, first.totalLen - offset), offset);
      offset += chunk.bytes.length;
    }
    return blob;
  }

  // ── Keymap ──

  keyAction(position: KeyPosition): Promise<KeyAction> {
    return this.client.call(Cmd.GetKeyAction, writeKeyPosition, position, readKeyAction);
  }

  setKeyAction(position: KeyPosition, action: KeyAction): Promise<void> {
    return this.client.call(Cmd.SetKeyAction, writeSetKeyRequest, { position, action }, readUnit);
  }

  /** The whole keymap as [layer][row][col]. */
  async keymap(onProgress?: (done: number, total: number) => void): Promise<KeyAction[][][]> {
    const { numLayers, numRows, numCols, bulkTransferSupported } = this.capabilities;
    const total = this.keyCount;
    const flat: KeyAction[] = [];
    while (flat.length < total) {
      const p = this.positionOf(flat.length);
      if (bulkTransferSupported) {
        const page = await this.client.call(
          Cmd.GetKeymapBulk,
          writeKeymapStart,
          { layer: p.layer, startRow: p.row, startCol: p.col },
          readKeyActions,
        );
        if (page.length === 0) throw new RynkProtocolError("the keymap ended early");
        flat.push(...page.slice(0, total - flat.length));
      } else {
        flat.push(await this.keyAction(p));
      }
      onProgress?.(flat.length, total);
    }
    return Array.from({ length: numLayers }, (_, l) =>
      Array.from({ length: numRows }, (_, r) =>
        flat.slice((l * numRows + r) * numCols, (l * numRows + r + 1) * numCols),
      ),
    );
  }

  /**
   * Writes consecutive keys from `start` (layer by layer, row by row), in as
   * few requests as the keyboard's bulk and payload limits allow.
   */
  async setKeys(start: KeyPosition, actions: readonly KeyAction[]): Promise<void> {
    if (!this.capabilities.bulkTransferSupported) {
      let index = this.indexOf(start);
      for (const action of actions) await this.setKeyAction(this.positionOf(index++), action);
      return;
    }
    const { maxPayloadSize: max, maxBulkKeys, numRows, numCols } = this.capabilities;
    const perLayer = numRows * numCols;
    let index = this.indexOf(start);
    let i = 0;
    while (i < actions.length) {
      // 3 bytes of start and up to 5 of length, then as many actions as fit,
      // no more than the keyboard takes at once and never past a layer's end.
      const room = Math.min(actions.length - i, maxBulkKeys, perLayer - (index % perLayer));
      let size = 8;
      let n = 0;
      while (n < room) {
        const next = encode(writeKeyAction, actions[i + n]).length;
        if (size + next > max && n > 0) break;
        size += next;
        n++;
      }
      const p = this.positionOf(index);
      const page = actions.slice(i, i + n);
      await this.client.call(
        Cmd.SetKeymapBulk,
        (w, req: typeof page) => {
          writeKeymapStart(w, { layer: p.layer, startRow: p.row, startCol: p.col });
          w.seq(req, writeKeyAction);
        },
        page,
        readUnit,
      );
      i += n;
      index += n;
    }
  }

  defaultLayer(): Promise<number> {
    return this.client.call(Cmd.GetDefaultLayer, writeUnit, undefined, readU8);
  }

  setDefaultLayer(layer: number): Promise<void> {
    return this.client.call(Cmd.SetDefaultLayer, u8, layer, readUnit);
  }

  currentLayer(): Promise<number> {
    return this.client.call(Cmd.GetCurrentLayer, writeUnit, undefined, readU8);
  }

  encoderAction(encoderId: number, layer: number): Promise<EncoderAction> {
    return this.client.call(
      Cmd.GetEncoderAction,
      writeEncoderRequest,
      { encoderId, layer },
      readEncoderAction,
    );
  }

  setEncoderAction(encoderId: number, layer: number, action: EncoderAction): Promise<void> {
    return this.client.call(
      Cmd.SetEncoderAction,
      (w, req: { encoderId: number; layer: number; action: EncoderAction }) => {
        writeEncoderRequest(w, req);
        writeEncoderAction(w, req.action);
      },
      { encoderId, layer, action },
      readUnit,
    );
  }

  // ── Combos, morse, macros, behaviour ──

  combo(index: number): Promise<Combo> {
    return this.client.call(Cmd.GetCombo, u8, index, readCombo);
  }

  setCombo(index: number, config: Combo): Promise<void> {
    return this.client.call(Cmd.SetCombo, writeIndexed(writeCombo), { index, config }, readUnit);
  }

  morse(index: number): Promise<Morse> {
    return this.client.call(Cmd.GetMorse, u8, index, readMorse);
  }

  setMorse(index: number, config: Morse): Promise<void> {
    return this.client.call(Cmd.SetMorse, writeIndexed(writeMorse), { index, config }, readUnit);
  }

  /** The macro buffer, read in the keyboard's chunks. */
  async macroBuffer(): Promise<Uint8Array> {
    const size = this.capabilities.macroSpaceSize;
    const out = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const data = await this.client.call(Cmd.GetMacro, u16, offset, (r) => r.bytes());
      if (data.length === 0) break;
      out.set(data.subarray(0, size - offset), offset);
      offset += data.length;
    }
    return out;
  }

  async setMacroBuffer(data: Uint8Array): Promise<void> {
    if (data.length > this.capabilities.macroSpaceSize) {
      throw new RynkProtocolError(
        `${data.length} bytes of macros don't fit in the keyboard's ${this.capabilities.macroSpaceSize}`,
      );
    }
    const chunk = Math.max(1, this.capabilities.macroChunkSize);
    for (let offset = 0; offset < data.length; offset += chunk) {
      await this.client.call(
        Cmd.SetMacro,
        writeSetMacroRequest,
        { offset, data: data.subarray(offset, offset + chunk) },
        readUnit,
      );
    }
  }

  behaviorConfig(): Promise<BehaviorConfig> {
    return this.client.call(Cmd.GetBehaviorConfig, writeUnit, undefined, readBehaviorConfig);
  }

  setBehaviorConfig(config: BehaviorConfig): Promise<void> {
    return this.client.call(Cmd.SetBehaviorConfig, writeBehaviorConfig, config, readUnit);
  }

  // ── internals ──

  private positionOf(index: number): KeyPosition {
    const { numRows, numCols } = this.capabilities;
    return {
      layer: Math.floor(index / (numRows * numCols)),
      row: Math.floor(index / numCols) % numRows,
      col: index % numCols,
    };
  }

  private indexOf(p: KeyPosition): number {
    const { numRows, numCols } = this.capabilities;
    return (p.layer * numRows + p.row) * numCols + p.col;
  }
}
