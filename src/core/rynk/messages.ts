// SPDX-License-Identifier: GPL-2.0-or-later
// Rynk commands and message types, after rmk-types 0.4.0 (protocol version
// 0.1): src/protocol/rynk/ (cmd ids, payload/*.rs, RynkError), action.rs
// (KeyAction, Action), keycode/{hid,consumer,system_control}.rs, modifier.rs,
// morse.rs, combo.rs. Field and variant order matter: postcard writes struct
// fields in declaration order and enum variants by declaration index (not by
// their #[repr] value), so the lists below keep rmk-types' order. The bytes
// are checked against rmk-types' wire_values.snap and wire_frames.snap.
//
// Left out for now: forks, connection, BLE, battery, peripheral and matrix
// status, WPM, sleep and LED topics' payloads (their commands are listed).

import { PostcardError, type Reader, type Writer } from "./postcard.ts";

/** Request commands (0x0000-0x7FFF); the reply echoes the command and SEQ. */
export const Cmd = {
  GetVersion: 0x0001,
  GetCapabilities: 0x0002,
  Reboot: 0x0003,
  BootloaderJump: 0x0004,
  StorageReset: 0x0005,
  GetLockStatus: 0x0006,
  UnlockPoll: 0x0007,
  Lock: 0x0008,
  GetLayout: 0x0009,
  GetDeviceInfo: 0x000a,
  GetKeyAction: 0x0101,
  SetKeyAction: 0x0102,
  GetDefaultLayer: 0x0103,
  SetDefaultLayer: 0x0104,
  GetEncoderAction: 0x0105,
  SetEncoderAction: 0x0106,
  GetKeymapBulk: 0x0107,
  SetKeymapBulk: 0x0108,
  GetMacro: 0x0201,
  SetMacro: 0x0202,
  GetCombo: 0x0301,
  SetCombo: 0x0302,
  GetComboBulk: 0x0303,
  SetComboBulk: 0x0304,
  GetMorse: 0x0401,
  SetMorse: 0x0402,
  GetMorseBulk: 0x0403,
  SetMorseBulk: 0x0404,
  GetFork: 0x0501,
  SetFork: 0x0502,
  GetBehaviorConfig: 0x0601,
  SetBehaviorConfig: 0x0602,
  GetConnectionType: 0x0701,
  GetConnectionStatus: 0x0702,
  GetBleStatus: 0x0703,
  SwitchBleProfile: 0x0704,
  ClearBleProfile: 0x0705,
  GetCurrentLayer: 0x0801,
  GetMatrixState: 0x0802,
  GetBatteryStatus: 0x0803,
  GetPeripheralStatus: 0x0804,
  GetWpm: 0x0805,
  GetSleepState: 0x0806,
  GetLedIndicator: 0x0807,
} as const;

/** Topics (0x8000-0xFFFF): pushed by the keyboard with SEQ 0 and a bare payload. */
export const Topic = {
  LayerChange: 0x8001,
  WpmUpdate: 0x8002,
  ConnectionChange: 0x8003,
  SleepState: 0x8004,
  LedIndicatorChange: 0x8005,
  BatteryStatusChange: 0x8006,
} as const;

export const isTopic = (cmd: number) => cmd >= 0x8000;

/** RynkError, by variant index. */
export const RYNK_ERRORS = [
  "Malformed",
  "NotReady",
  "StorageFault",
  "Internal",
  "Unimplemented",
  "Invalid",
  "UnknownCmd",
  "Locked",
  "Busy",
] as const;
export type RynkErrorCode = (typeof RYNK_ERRORS)[number];

/** The protocol version this port follows (ProtocolVersion::CURRENT). */
export const PROTOCOL_VERSION = { major: 0, minor: 1 } as const;

// ── Small helpers ───────────────────────────────────────────────────────────

/** Reads an enum variant index, refusing ones past the known variants. */
function variant(r: Reader, count: number, what: string): number {
  const i = r.varint();
  if (i >= count) throw new PostcardError(`unknown ${what} variant ${i}`);
  return i;
}

function indexOf<T>(list: readonly T[], value: T, what: string): number {
  const i = list.indexOf(value);
  if (i < 0) throw new PostcardError(`unknown ${what} ${String(value)}`);
  return i;
}

// ── Device ──────────────────────────────────────────────────────────────────

export interface ProtocolVersion {
  major: number;
  minor: number;
}

export const writeProtocolVersion = (w: Writer, v: ProtocolVersion) => w.u8(v.major).u8(v.minor);
export const readProtocolVersion = (r: Reader): ProtocolVersion => ({ major: r.u8(), minor: r.u8() });

export interface DeviceCapabilities {
  numLayers: number;
  numRows: number;
  numCols: number;
  numEncoders: number;
  maxCombos: number;
  maxComboKeys: number;
  /** Bytes of macro storage; 0 turns the macro commands off. */
  macroSpaceSize: number;
  maxMorse: number;
  maxPatternsPerKey: number;
  maxForks: number;
  storageEnabled: boolean;
  lightingEnabled: boolean;
  isSplit: boolean;
  numSplitPeripherals: number;
  bleEnabled: boolean;
  numBleProfiles: number;
  /** Largest payload a frame may carry, after the header. */
  maxPayloadSize: number;
  /** Keys per GetKeymapBulk page (the stride to advance by). */
  maxBulkKeys: number;
  /** Combos or morses per bulk page. */
  maxBulkItems: number;
  macroChunkSize: number;
  bulkTransferSupported: boolean;
}

export function writeCapabilities(w: Writer, c: DeviceCapabilities): void {
  w.u8(c.numLayers).u8(c.numRows).u8(c.numCols);
  w.u8(c.numEncoders).u8(c.maxCombos).u8(c.maxComboKeys).u16(c.macroSpaceSize);
  w.u8(c.maxMorse).u8(c.maxPatternsPerKey).u8(c.maxForks);
  w.bool(c.storageEnabled).bool(c.lightingEnabled);
  w.bool(c.isSplit).u8(c.numSplitPeripherals).bool(c.bleEnabled).u8(c.numBleProfiles);
  w.u16(c.maxPayloadSize).u8(c.maxBulkKeys).u8(c.maxBulkItems).u16(c.macroChunkSize);
  w.bool(c.bulkTransferSupported);
}

export function readCapabilities(r: Reader): DeviceCapabilities {
  return {
    numLayers: r.u8(),
    numRows: r.u8(),
    numCols: r.u8(),
    numEncoders: r.u8(),
    maxCombos: r.u8(),
    maxComboKeys: r.u8(),
    macroSpaceSize: r.u16(),
    maxMorse: r.u8(),
    maxPatternsPerKey: r.u8(),
    maxForks: r.u8(),
    storageEnabled: r.bool(),
    lightingEnabled: r.bool(),
    isSplit: r.bool(),
    numSplitPeripherals: r.u8(),
    bleEnabled: r.bool(),
    numBleProfiles: r.u8(),
    maxPayloadSize: r.u16(),
    maxBulkKeys: r.u8(),
    maxBulkItems: r.u8(),
    macroChunkSize: r.u16(),
    bulkTransferSupported: r.bool(),
  };
}

export interface DeviceInfo {
  rmkVersion: { major: number; minor: number; patch: number };
  vendorId: number;
  productId: number;
  manufacturer: string;
  productName: string;
  serialNumber: string;
}

export function writeDeviceInfo(w: Writer, d: DeviceInfo): void {
  w.u8(d.rmkVersion.major).u8(d.rmkVersion.minor).u8(d.rmkVersion.patch);
  w.u16(d.vendorId).u16(d.productId).string(d.manufacturer).string(d.productName).string(d.serialNumber);
}

export function readDeviceInfo(r: Reader): DeviceInfo {
  return {
    rmkVersion: { major: r.u8(), minor: r.u8(), patch: r.u8() },
    vendorId: r.u16(),
    productId: r.u16(),
    manufacturer: r.string(),
    productName: r.string(),
    serialNumber: r.string(),
  };
}

export interface LockStatus {
  locked: boolean;
  /** True while an unlock is armed (UnlockPoll) and the keys are being held. */
  unlocking: boolean;
  remainingKeys: number;
  /** The keys to hold to unlock, as [row, col]; at most four. */
  keyPositions: [number, number][];
}

export function writeLockStatus(w: Writer, s: LockStatus): void {
  w.bool(s.locked).bool(s.unlocking).u8(s.remainingKeys);
  w.seq(s.keyPositions, (w, [row, col]) => w.u8(row).u8(col));
}

export function readLockStatus(r: Reader): LockStatus {
  return {
    locked: r.bool(),
    unlocking: r.bool(),
    remainingKeys: r.u8(),
    keyPositions: r.seq((r) => [r.u8(), r.u8()] as [number, number]),
  };
}

export interface LayoutChunk {
  /** Length of the whole compressed layout blob. */
  totalLen: number;
  bytes: Uint8Array;
}

export const writeLayoutChunk = (w: Writer, c: LayoutChunk) => w.u32(c.totalLen).bytes(c.bytes);
export const readLayoutChunk = (r: Reader): LayoutChunk => ({ totalLen: r.u32(), bytes: r.bytes() });

export type StorageResetMode = "Full" | "LayoutOnly";
const STORAGE_RESET_MODES: readonly StorageResetMode[] = ["Full", "LayoutOnly"];
export const writeStorageResetMode = (w: Writer, m: StorageResetMode) =>
  w.varint(indexOf(STORAGE_RESET_MODES, m, "storage reset mode"));

// ── Keycodes ────────────────────────────────────────────────────────────────

/** HidKeyCode's variants: every usage 0x00-0xC2, then 0xCD-0xDF (mouse), then 0xE0-0xE7 (modifiers). */
export function hidIndexOf(usage: number): number {
  if (usage >= 0 && usage <= 0xc2) return usage;
  if (usage >= 0xcd && usage <= 0xdf) return 195 + usage - 0xcd;
  if (usage >= 0xe0 && usage <= 0xe7) return 214 + usage - 0xe0;
  throw new PostcardError(`RMK has no HID key 0x${usage.toString(16)}`);
}

export function hidUsageOf(index: number): number {
  if (index <= 194) return index;
  if (index <= 213) return 0xcd + index - 195;
  if (index <= 221) return 0xe0 + index - 214;
  throw new PostcardError(`unknown HID key variant ${index}`);
}

/** True for a usage RMK's HidKeyCode has. */
export const isRmkHidUsage = (usage: number) =>
  (usage >= 0 && usage <= 0xc2) || (usage >= 0xcd && usage <= 0xe7);

/** ConsumerKey's variants, as HID consumer usages (From<ConsumerKey> for u16). */
export const CONSUMER_USAGES: readonly number[] = [
  0x00, 0x65, 0x6f, 0x70, 0xb0, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xbc, 0xcc, 0xcd, 0xe2,
  0xe9, 0xea, 0xeb, 0x18a, 0x192, 0x194, 0x19e, 0x19f, 0x1cb, 0x201, 0x202, 0x203, 0x204, 0x205, 0x206, 0x207,
  0x208, 0x209, 0x21a, 0x21b, 0x21c, 0x21d, 0x21e, 0x21f, 0x221, 0x223, 0x224, 0x225, 0x226, 0x227, 0x22a,
  0x29d, 0x29f, 0x2a0,
];

/** SystemControlKey's variants, as HID generic desktop usages. */
export const SYSTEM_CONTROL_USAGES: readonly number[] = [0x00, 0x81, 0x82, 0x83, 0x8f];

/** A key a press sends: a keyboard key, a consumer control or a system control, by HID usage. */
export type KeyCode =
  { page: "hid"; usage: number } | { page: "consumer"; usage: number } | { page: "system"; usage: number };

const KEYCODE_PAGES = ["hid", "consumer", "system"] as const;

export function writeKeyCode(w: Writer, k: KeyCode): void {
  w.varint(KEYCODE_PAGES.indexOf(k.page));
  if (k.page === "hid") w.varint(hidIndexOf(k.usage));
  else if (k.page === "consumer") w.varint(indexOf(CONSUMER_USAGES, k.usage, "consumer usage"));
  else w.varint(indexOf(SYSTEM_CONTROL_USAGES, k.usage, "system control usage"));
}

export function readKeyCode(r: Reader): KeyCode {
  const page = KEYCODE_PAGES[variant(r, 3, "KeyCode")];
  if (page === "hid") return { page, usage: hidUsageOf(r.varint()) };
  const list = page === "consumer" ? CONSUMER_USAGES : SYSTEM_CONTROL_USAGES;
  return { page, usage: list[variant(r, list.length, `${page} key`)] };
}

/**
 * Modifiers as RMK's ModifierCombination byte: bits 0-3 left Ctrl, Shift,
 * Alt, GUI; bits 4-7 the right ones (QMK's 5-bit form has one "right" bit).
 */
export type Mods = number;

// ── Actions ─────────────────────────────────────────────────────────────────

export const LIGHT_ACTIONS = [
  "BacklightOn",
  "BacklightOff",
  "BacklightToggle",
  "BacklightDown",
  "BacklightUp",
  "BacklightStep",
  "BacklightToggleBreathing",
  "RgbTog",
  "RgbModeForward",
  "RgbModeReverse",
  "RgbHui",
  "RgbHud",
  "RgbSai",
  "RgbSad",
  "RgbVai",
  "RgbVad",
  "RgbSpi",
  "RgbSpd",
  "RgbModePlain",
  "RgbModeBreathe",
  "RgbModeRainbow",
  "RgbModeSwirl",
  "RgbModeSnake",
  "RgbModeKnight",
  "RgbModeXmas",
  "RgbModeGradient",
  "RgbModeRgbtest",
  "RgbModeTwinkle",
] as const;
export type LightAction = (typeof LIGHT_ACTIONS)[number];

export const KEYBOARD_ACTIONS = [
  "Bootloader",
  "Reboot",
  "DebugToggle",
  "ClearEeprom",
  "OutputAuto",
  "OutputUsb",
  "OutputBluetooth",
  "ComboOn",
  "ComboOff",
  "ComboToggle",
  "CapsWordToggle",
] as const;
export type KeyboardAction = (typeof KEYBOARD_ACTIONS)[number];

export const SPECIAL_KEYS = ["GraveEscape", "Repeat"] as const;
export type SpecialKey = (typeof SPECIAL_KEYS)[number];

type LayerActionType =
  | "LayerOn"
  | "LayerOff"
  | "LayerToggle"
  | "DefaultLayer"
  | "LayerToggleOnly"
  | "OneShotLayer"
  | "PersistentDefaultLayer";

/** What a key does on its own (rmk-types Action). */
export type Action =
  | { type: "No" | "TriLayerLower" | "TriLayerUpper" }
  | { type: "Key"; key: KeyCode }
  | { type: "Modifier" | "OneShotModifier"; mods: Mods }
  | { type: "KeyWithModifier"; usage: number; mods: Mods }
  | { type: "OneShotKey"; usage: number }
  | { type: LayerActionType; layer: number }
  | { type: "LayerOnWithModifier"; layer: number; mods: Mods }
  | { type: "TriggerMacro"; index: number }
  | { type: "User"; id: number }
  | { type: "Light"; action: LightAction }
  | { type: "KeyboardControl"; action: KeyboardAction }
  | { type: "Special"; key: SpecialKey };

/** Action's variants by index (Steno, behind a feature, would be 21). */
const ACTION_TYPES = [
  "No",
  "Key",
  "Modifier",
  "KeyWithModifier",
  "LayerOn",
  "LayerOnWithModifier",
  "LayerOff",
  "LayerToggle",
  "DefaultLayer",
  "LayerToggleOnly",
  "TriLayerLower",
  "TriLayerUpper",
  "TriggerMacro",
  "OneShotLayer",
  "OneShotModifier",
  "OneShotKey",
  "Light",
  "KeyboardControl",
  "Special",
  "User",
  "PersistentDefaultLayer",
] as const satisfies readonly Action["type"][];

export function writeAction(w: Writer, a: Action): void {
  w.varint(ACTION_TYPES.indexOf(a.type));
  switch (a.type) {
    case "No":
    case "TriLayerLower":
    case "TriLayerUpper":
      return;
    case "Key":
      return writeKeyCode(w, a.key);
    case "Modifier":
    case "OneShotModifier":
      w.u8(a.mods);
      return;
    case "KeyWithModifier":
      w.varint(hidIndexOf(a.usage)).u8(a.mods);
      return;
    case "OneShotKey":
      w.varint(hidIndexOf(a.usage));
      return;
    case "LayerOnWithModifier":
      w.u8(a.layer).u8(a.mods);
      return;
    case "TriggerMacro":
      w.u8(a.index);
      return;
    case "User":
      w.u8(a.id);
      return;
    case "Light":
      w.varint(indexOf(LIGHT_ACTIONS, a.action, "light action"));
      return;
    case "KeyboardControl":
      w.varint(indexOf(KEYBOARD_ACTIONS, a.action, "keyboard action"));
      return;
    case "Special":
      w.varint(indexOf(SPECIAL_KEYS, a.key, "special key"));
      return;
    default:
      w.u8(a.layer);
  }
}

export function readAction(r: Reader): Action {
  const type = ACTION_TYPES[variant(r, ACTION_TYPES.length, "Action")];
  switch (type) {
    case "No":
    case "TriLayerLower":
    case "TriLayerUpper":
      return { type };
    case "Key":
      return { type, key: readKeyCode(r) };
    case "Modifier":
    case "OneShotModifier":
      return { type, mods: r.u8() };
    case "KeyWithModifier":
      return { type, usage: hidUsageOf(r.varint()), mods: r.u8() };
    case "OneShotKey":
      return { type, usage: hidUsageOf(r.varint()) };
    case "LayerOnWithModifier":
      return { type, layer: r.u8(), mods: r.u8() };
    case "TriggerMacro":
      return { type, index: r.u8() };
    case "User":
      return { type, id: r.u8() };
    case "Light":
      return { type, action: LIGHT_ACTIONS[variant(r, LIGHT_ACTIONS.length, "LightAction")] };
    case "KeyboardControl":
      return { type, action: KEYBOARD_ACTIONS[variant(r, KEYBOARD_ACTIONS.length, "KeyboardAction")] };
    case "Special":
      return { type, key: SPECIAL_KEYS[variant(r, SPECIAL_KEYS.length, "SpecialKey")] };
    default:
      return { type, layer: r.u8() };
  }
}

/** TapHold's profile byte that means "the keyboard's default morse profile". */
export const DEFAULT_PROFILE = 0xff;

/** What a key position holds (rmk-types KeyAction). */
export type KeyAction =
  | { type: "No" }
  | { type: "Transparent" }
  | { type: "Single" | "Tap"; action: Action }
  | { type: "TapHold"; tap: Action; hold: Action; profile: number }
  | { type: "Morse"; index: number };

const KEY_ACTION_TYPES = ["No", "Transparent", "Single", "Tap", "TapHold", "Morse"] as const;

export function writeKeyAction(w: Writer, k: KeyAction): void {
  w.varint(KEY_ACTION_TYPES.indexOf(k.type));
  if (k.type === "Single" || k.type === "Tap") writeAction(w, k.action);
  else if (k.type === "TapHold") {
    writeAction(w, k.tap);
    writeAction(w, k.hold);
    w.u8(k.profile);
  } else if (k.type === "Morse") w.u8(k.index);
}

export function readKeyAction(r: Reader): KeyAction {
  const type = KEY_ACTION_TYPES[variant(r, KEY_ACTION_TYPES.length, "KeyAction")];
  if (type === "Single" || type === "Tap") return { type, action: readAction(r) };
  if (type === "TapHold") return { type, tap: readAction(r), hold: readAction(r), profile: r.u8() };
  if (type === "Morse") return { type, index: r.u8() };
  return { type };
}

// ── Keymap and encoders ─────────────────────────────────────────────────────

export interface KeyPosition {
  layer: number;
  row: number;
  col: number;
}

export const writeKeyPosition = (w: Writer, p: KeyPosition) => w.u8(p.layer).u8(p.row).u8(p.col);
export const readKeyPosition = (r: Reader): KeyPosition => ({ layer: r.u8(), row: r.u8(), col: r.u8() });

export interface SetKeyRequest {
  position: KeyPosition;
  action: KeyAction;
}

export function writeSetKeyRequest(w: Writer, s: SetKeyRequest): void {
  writeKeyPosition(w, s.position);
  writeKeyAction(w, s.action);
}

export const readSetKeyRequest = (r: Reader): SetKeyRequest => ({
  position: readKeyPosition(r),
  action: readKeyAction(r),
});

/** GetKeymapBulkRequest; also the start of SetKeymapBulkRequest. */
export interface KeymapStart {
  layer: number;
  startRow: number;
  startCol: number;
}

export const writeKeymapStart = (w: Writer, s: KeymapStart) => w.u8(s.layer).u8(s.startRow).u8(s.startCol);
export const readKeymapStart = (r: Reader): KeymapStart => ({
  layer: r.u8(),
  startRow: r.u8(),
  startCol: r.u8(),
});

export const writeKeyActions = (w: Writer, actions: readonly KeyAction[]) => w.seq(actions, writeKeyAction);
export const readKeyActions = (r: Reader): KeyAction[] => r.seq(readKeyAction);

export interface EncoderRequest {
  encoderId: number;
  layer: number;
}

export const writeEncoderRequest = (w: Writer, e: EncoderRequest) => w.u8(e.encoderId).u8(e.layer);
export const readEncoderRequest = (r: Reader): EncoderRequest => ({ encoderId: r.u8(), layer: r.u8() });

export interface EncoderAction {
  clockwise: KeyAction;
  counterClockwise: KeyAction;
}

export function writeEncoderAction(w: Writer, e: EncoderAction): void {
  writeKeyAction(w, e.clockwise);
  writeKeyAction(w, e.counterClockwise);
}

export const readEncoderAction = (r: Reader): EncoderAction => ({
  clockwise: readKeyAction(r),
  counterClockwise: readKeyAction(r),
});

// ── Combos, morse (tap dance), macros, behaviour ────────────────────────────

export interface Combo {
  /** The keys pressed together (no padding). */
  actions: KeyAction[];
  output: KeyAction;
  /** Only on this layer, or on every layer when null. */
  layer: number | null;
}

export function writeCombo(w: Writer, c: Combo): void {
  writeKeyActions(w, c.actions);
  writeKeyAction(w, c.output);
  w.option(c.layer, (w, l) => w.u8(l));
}

export const readCombo = (r: Reader): Combo => ({
  actions: readKeyActions(r),
  output: readKeyAction(r),
  layer: r.option((r) => r.u8()),
});

/**
 * A morse pattern: taps (0) and holds (1) after a leading 1 bit, so a single
 * tap is 0b10, a single hold 0b11, tap then hold 0b101. 0 is invalid.
 */
export type MorsePattern = number;
export const MORSE_TAP: MorsePattern = 0b10;
export const MORSE_HOLD: MorsePattern = 0b11;

export interface Morse {
  /** MorseProfile packed into a u64 (mode, hold/gap/quick-tap times); 0 is the default. */
  profile: bigint;
  /** What each pattern does, in the keyboard's order. */
  actions: [MorsePattern, Action][];
}

export function writeMorse(w: Writer, m: Morse): void {
  w.u64(m.profile);
  w.seq(m.actions, (w, [pattern, action]) => {
    w.u16(pattern);
    writeAction(w, action);
  });
}

export const readMorse = (r: Reader): Morse => ({
  profile: r.u64(),
  actions: r.seq((r) => [r.u16(), readAction(r)] as [MorsePattern, Action]),
});

/** SetComboRequest / SetMorseRequest: a slot index, then the entry. */
export function writeIndexed<T>(write: (w: Writer, v: T) => void) {
  return (w: Writer, v: { index: number; config: T }) => {
    w.u8(v.index);
    write(w, v.config);
  };
}

export function readIndexed<T>(read: (r: Reader) => T) {
  return (r: Reader) => ({ index: r.u8(), config: read(r) });
}

export interface MacroRequest {
  /** Byte offset into the macro buffer. */
  offset: number;
  data: Uint8Array;
}

export const writeSetMacroRequest = (w: Writer, m: MacroRequest) => w.u16(m.offset).bytes(m.data);
export const readSetMacroRequest = (r: Reader): MacroRequest => ({ offset: r.u16(), data: r.bytes() });

export interface BehaviorConfig {
  comboTimeoutMs: number;
  oneshotTimeoutMs: number;
  tapIntervalMs: number;
  tapCapslockIntervalMs: number;
  morseDefaultProfile: bigint;
  morsePriorIdleTimeMs: number;
}

export function writeBehaviorConfig(w: Writer, b: BehaviorConfig): void {
  w.u16(b.comboTimeoutMs).u16(b.oneshotTimeoutMs).u16(b.tapIntervalMs).u16(b.tapCapslockIntervalMs);
  w.u64(b.morseDefaultProfile).u16(b.morsePriorIdleTimeMs);
}

export const readBehaviorConfig = (r: Reader): BehaviorConfig => ({
  comboTimeoutMs: r.u16(),
  oneshotTimeoutMs: r.u16(),
  tapIntervalMs: r.u16(),
  tapCapslockIntervalMs: r.u16(),
  morseDefaultProfile: r.u64(),
  morsePriorIdleTimeMs: r.u16(),
});

// ── Replies ─────────────────────────────────────────────────────────────────

/** A reply's payload: Result<T, RynkError> (0 = Ok then T, 1 = Err then the error). */
export type Reply<T> = { ok: true; value: T } | { ok: false; error: RynkErrorCode };

export function readReply<T>(read: (r: Reader) => T) {
  return (r: Reader): Reply<T> => {
    const tag = variant(r, 2, "Result");
    if (tag === 0) return { ok: true, value: read(r) };
    return { ok: false, error: RYNK_ERRORS[variant(r, RYNK_ERRORS.length, "RynkError")] };
  };
}

export function writeReply<T>(write: (w: Writer, v: T) => void) {
  return (w: Writer, reply: Reply<T>) => {
    if (reply.ok) {
      w.varint(0);
      write(w, reply.value);
    } else {
      w.varint(1).varint(RYNK_ERRORS.indexOf(reply.error));
    }
  };
}

/** For () payloads. */
export const writeUnit = () => undefined;
export const readUnit = () => undefined;
