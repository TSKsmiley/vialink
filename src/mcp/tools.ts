// SPDX-License-Identifier: GPL-2.0-or-later
// The MCP server's tools: read the keyboard (keymap, layers, tap dance,
// combos, macros, key overrides, QMK settings, lighting) and change it.
// Every write goes through the Keyboard and its extensions, so through the
// one RequestQueue, with the same validation, unlock checks and undo history
// as the app; each one is a single undo step (undo_last reverts it).
// Keycodes are QMK expressions parsed by the core's KeycodeTable.
//
// The tools know nothing of where they run: the keyboard, backups and files
// come from a ToolHost (host.ts), so this file imports neither Node nor the
// DOM. In the desktop app the host is the keyboard open in ViaLink.

import { combosOf, describeCombo, type ComboEntry } from "../core/extensions/combos.api.ts";
import { keyOverridesOf } from "../core/extensions/key-overrides.api.ts";
import { layerNamesOf } from "../core/extensions/layerNames.api.ts";
import { pasteLayer, shareData } from "../core/extensions/layer-sharing.api.ts";
import { lightingOf } from "../core/extensions/lighting.api.ts";
import { macrosOf, type MacroAction } from "../core/extensions/macros.api.ts";
import { qmkSettingsOf, qsidLabel } from "../core/extensions/qmk-settings.api.ts";
import { keycodeDescriptions, layerNames as layerNameService } from "../core/extensions/services.ts";
import { tapDanceOf, type TapDanceEntry } from "../core/extensions/tap-dance.api.ts";
import { BUILTIN_EXTENSIONS } from "../core/extensions/index.ts";
import type { Keyboard } from "../core/keyboard.ts";
import { layerKeyOf, visibleKeys, visiblePositions } from "../core/layerInfo.ts";
import { placeLayout, shapeBox } from "../core/definition/geometry.ts";
import { clearLayer, planPaste, snapshotLayer, swapLayers } from "../core/layers.ts";
import { runUnlock } from "../core/unlock.ts";
import { planLayoutRestore, readLayoutFile, saveVialink, type LayoutRestorePlan } from "../core/vialink.ts";
import { applyVilRestore, parseVil, planVilRestore, saveVil } from "../core/vil.ts";
import { slug, stamp, unlockKeys, type SavedLayout, type ToolHost } from "./host.ts";
import { ToolError, type Tool } from "./protocol.ts";

// ── Schemas ────────────────────────────────────────────────────────────────

const KEYBOARD = {
  type: "string",
  description:
    "Device path from list_keyboards (e.g. /dev/hidraw3, or demo:klor). Optional when only one keyboard is connected.",
};
const LAYER = { type: "integer", minimum: 0, description: "Layer number, 0-based." };
const KEYCODE = {
  type: "string",
  description:
    "QMK keycode expression as in Vial: KC_A, LCTL(KC_C), LT(1, KC_SPC), MT(MOD_LSFT, KC_A), MO(2), TD(0), M3, KC_TRNS, KC_NO, or 0x1234.",
};
const CONFIRM = {
  type: "boolean",
  description: "Set only after the user agreed to a question a previous call returned.",
};

function schema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return {
    type: "object",
    properties: { keyboard: KEYBOARD, ...properties },
    required,
    additionalProperties: false,
  };
}

// ── Argument helpers ───────────────────────────────────────────────────────

function int(args: Record<string, unknown>, name: string, optional?: false): number;
function int(args: Record<string, unknown>, name: string, optional: true): number | undefined;
function int(args: Record<string, unknown>, name: string, optional = false): number | undefined {
  const v = args[name];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw new ToolError(`Missing argument: ${name}`);
  }
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n))
    throw new ToolError(`${name} must be an integer, not ${JSON.stringify(v)}`);
  return n;
}

function str(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== "string") throw new ToolError(`Missing argument: ${name} (a string)`);
  return v;
}

function keyboardArg(args: Record<string, unknown>): string | undefined {
  return typeof args.keyboard === "string" && args.keyboard !== "" ? args.keyboard : undefined;
}

function checkLayer(kb: Keyboard, layer: number): void {
  if (layer < 0 || layer >= kb.layers) {
    throw new ToolError(`Layer ${layer} does not exist: this keyboard has layers 0 to ${kb.layers - 1}.`);
  }
}

/** Parses a keycode expression with the board's table; errors say what was wrong. */
function parseKeycode(kb: Keyboard, value: unknown, what = "keycode"): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff) return value;
  if (typeof value !== "string" || value.trim() === "")
    throw new ToolError(`${what} must be a QMK keycode string`);
  try {
    return kb.keycodes.parse(value.trim());
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new ToolError(`"${value}" is not a valid keycode for this keyboard (${what}): ${why}`);
  }
}

// ── Describing keys ────────────────────────────────────────────────────────

const ACTION_TEXT: Record<string, (layer: number) => string> = {
  MO: (l) => `layer ${l} while held`,
  TG: (l) => `toggle layer ${l}`,
  TO: (l) => `switch to layer ${l}`,
  TT: (l) => `layer ${l} while held, toggles it after repeated taps`,
  OSL: (l) => `layer ${l} for the next key (one-shot)`,
  DF: (l) => `set default layer to ${l}`,
  PDF: (l) => `set default layer to ${l} (persistent)`,
};

/** What a keycode does, in words, e.g. "Space; layer 1 while held". */
function keyLabel(kb: Keyboard, code: number): string {
  for (const d of kb.provided(keycodeDescriptions)) {
    const text = d.describe(code)?.text;
    if (text) return text;
  }
  const t = kb.keycodes;
  const layerKey = layerKeyOf(t, kb.layers, code);
  if (layerKey) {
    if (layerKey.action === "LT" && layerKey.tap !== undefined) {
      return `${keyLabel(kb, layerKey.tap)} when tapped, layer ${layerKey.layer} while held`;
    }
    return ACTION_TEXT[layerKey.action]?.(layerKey.layer) ?? t.serialize(code);
  }
  if (code === 0) return "(none)";
  if (code === 1) return "(transparent)";
  const label = t.label(code);
  const text = label.text.replace(/\n/g, " ").trim();
  return label.inner ? `${text} ${label.inner.replace(/\n/g, " ").trim()}`.trim() : text || t.serialize(code);
}

function keyInfo(kb: Keyboard, code: number) {
  return { keycode: kb.keycodes.serialize(code), label: keyLabel(kb, code) };
}

function layerName(kb: Keyboard, layer: number): string | null {
  for (const p of kb.provided(layerNameService)) {
    const name = p.name(layer);
    if (name) return name;
  }
  return null;
}

/** The keys of one layer, in reading order, numbered by position. */
function layerKeys(kb: Keyboard, layer: number) {
  return visiblePositions(kb).map((p, index) => ({
    index,
    row: p.row,
    col: p.col,
    ...keyInfo(kb, kb.getKey(layer, p.row, p.col) ?? 0),
  }));
}

interface EncoderPlace {
  index: number;
  side?: "left" | "centre" | "right";
  /** The drawn centre, in key units from the layout's top left. */
  position?: { x: number; y: number };
  likely_press_key?: { row: number; col: number };
}

/** An encoder's push button is drawn against it; a key further off (in key units) is just a neighbour. */
const PRESS_REACH = 1.25;

/**
 * Where each encoder sits, so a model can tell "the left knob" from its index:
 * the side of the board as drawn, and the key drawn next to it, which on most
 * boards is the encoder's push button (Vial definitions don't say so). Both are
 * left out when unknown, e.g. for an encoder the layout options hide.
 */
function encoderPlaces(kb: Keyboard): EncoderPlace[] {
  const placed = placeLayout(kb.keys, kb.encoders, kb.layoutChoices);
  const keys = placed.keys.map((p) => ({ row: p.shape.row, col: p.shape.col, box: shapeBox(p) }));
  return kb.encoderIndices.map((index) => {
    const boxes = placed.encoders.filter((p) => p.shape.index === index).map(shapeBox);
    if (boxes.length === 0) return { index };
    // The two directions are drawn side by side: the encoder is between them.
    const cx = boxes.reduce((sum, b) => sum + b.cx, 0) / boxes.length;
    const cy = boxes.reduce((sum, b) => sum + b.cy, 0) / boxes.length;
    const off = cx - placed.width / 2;
    const side = Math.abs(off) < 0.5 ? "centre" : off < 0 ? "left" : "right";
    let near: { row: number; col: number; distance: number } | null = null;
    for (const { row, col, box } of keys) {
      const distance = Math.min(...boxes.map((b) => Math.hypot(box.cx - b.cx, box.cy - b.cy)));
      if (distance <= PRESS_REACH && (!near || distance < near.distance)) near = { row, col, distance };
    }
    return {
      index,
      side,
      position: { x: Math.round(cx * 100) / 100, y: Math.round(cy * 100) / 100 },
      ...(near ? { likely_press_key: { row: near.row, col: near.col } } : {}),
    };
  });
}

function layerEncoders(kb: Keyboard, layer: number) {
  return encoderPlaces(kb).map(({ index, side }) => ({
    index,
    ...(side ? { side } : {}),
    counter_clockwise: keyInfo(kb, kb.getEncoder(layer, index, 0) ?? 0),
    clockwise: keyInfo(kb, kb.getEncoder(layer, index, 1) ?? 0),
  }));
}

/** Characters per key unit in {@link layerGrid}. */
const CELL = 9;

/**
 * A plain-text picture of a layer: each key's keycode (without KC_) drawn at
 * its place in the layout, one text line per half key height, so column
 * stagger shows. Rotated keys (thumb clusters) are drawn unrotated.
 */
function layerGrid(kb: Keyboard, layer: number): string {
  const seen = new Set<string>();
  const keys = visibleKeys(kb).filter((k) => {
    const id = `${k.row},${k.col}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  if (keys.length === 0) return "";
  const minX = Math.min(...keys.map((k) => k.x));
  const minY = Math.min(...keys.map((k) => k.y));
  const lines: string[][] = [];
  for (const k of [...keys].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const line = Math.round((k.y - minY) * 2);
    const cells = (lines[line] ??= []);
    let start = Math.round((k.x - minX) * CELL);
    while (cells.slice(start, start + CELL).some((c) => c !== undefined && c !== " ")) start++;
    const name = kb.keycodes.serialize(kb.getKey(layer, k.row, k.col) ?? 0).replace(/^KC_/, "");
    const text = (name.length > CELL - 1 ? name.slice(0, CELL - 2) + "…" : name).padEnd(CELL - 1) + " ";
    for (let i = 0; i < text.length; i++) cells[start + i] = text[i];
  }
  return Array.from(lines, (cells) =>
    Array.from(cells ?? [], (c) => c ?? " ")
      .join("")
      .trimEnd(),
  )
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/** Resolves a key given as row+col or as a position index (get_keymap's `index`). */
function resolvePosition(kb: Keyboard, args: Record<string, unknown>): { row: number; col: number } {
  const index = int(args, "index", true);
  const row = int(args, "row", true);
  const col = int(args, "col", true);
  if (row !== undefined && col !== undefined) {
    if (kb.getKey(0, row, col) === undefined)
      throw new ToolError(`There is no key at row ${row}, col ${col}.`);
    return { row, col };
  }
  if (index !== undefined) {
    const positions = visiblePositions(kb);
    const p = positions[index];
    if (!p) throw new ToolError(`Position index ${index} does not exist (0 to ${positions.length - 1}).`);
    return p;
  }
  throw new ToolError("Give the key as row and col, or as index (from get_keymap).");
}

function withBackup<T extends object>(result: T, backup: string | null, notices: string[]): T {
  return {
    ...result,
    ...(backup ? { backup: `Saved a backup of the layout before this first change: ${backup}` } : {}),
    ...(notices.length > 0 ? { notices } : {}),
  };
}

// ── Macros ─────────────────────────────────────────────────────────────────

function parseMacro(kb: Keyboard, value: unknown): MacroAction[] {
  if (!Array.isArray(value)) throw new ToolError("actions must be a list");
  return value.map((raw, i): MacroAction => {
    const a = raw as Record<string, unknown>;
    if (!a || typeof a !== "object") throw new ToolError(`action ${i} must be an object`);
    if (a.type === "text") {
      if (typeof a.text !== "string") throw new ToolError(`action ${i}: text needs a "text" string`);
      return { type: "text", text: a.text };
    }
    if (a.type === "delay") {
      const ms = a.delay ?? a.ms;
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > 64000) {
        throw new ToolError(`action ${i}: delay needs "delay" in milliseconds (0 to 64000)`);
      }
      return { type: "delay", delay: ms };
    }
    if (a.type === "tap" || a.type === "down" || a.type === "up") {
      const keys = Array.isArray(a.keys) ? a.keys : typeof a.keys === "string" ? [a.keys] : null;
      if (!keys || keys.length === 0)
        throw new ToolError(`action ${i}: ${a.type} needs "keys", a list of keycodes`);
      return {
        type: a.type,
        keys: keys.map((k) => kb.keycodes.serialize(parseKeycode(kb, k, `macro action ${i} key`))),
      };
    }
    throw new ToolError(`action ${i}: type must be text, tap, down, up or delay`);
  });
}

function macroJson(actions: readonly MacroAction[]): unknown[] {
  return actions.map((a) =>
    a.type === "text" || a.type === "delay" ? a : { type: a.type, keys: a.keys.map(String) },
  );
}

// ── Layout files ───────────────────────────────────────────────────────────

function planFile(kb: Keyboard, text: string): LayoutRestorePlan {
  const read = readLayoutFile(text);
  if (read.kind === "vialink") return planLayoutRestore(kb, read.file, BUILTIN_EXTENSIONS);
  return { ...planVilRestore(kb, parseVil(read.text)), notes: [], turnOn: [], afterApply: () => undefined };
}

function describeOp(kb: Keyboard, op: LayoutRestorePlan["ops"][number]): string {
  if (op.kind === "key")
    return `layer ${op.layer} key (${op.row}, ${op.col}) → ${kb.keycodes.serialize(op.code)}`;
  if (op.kind === "encoder") {
    return `layer ${op.layer} encoder ${op.index} ${op.direction === 0 ? "counter-clockwise" : "clockwise"} → ${kb.keycodes.serialize(op.code)}`;
  }
  if (op.kind === "layoutOptions") return `layout options → ${op.value}`;
  return op.description;
}

// ── The tools ──────────────────────────────────────────────────────────────

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export function makeTools(host: ToolHost): Tool[] {
  const open = (args: Record<string, unknown>) => host.keyboard(keyboardArg(args));
  const files = (kb: Keyboard) => ({ vil: saveVil(kb), vialink: saveVialink(kb, { app: host.appName }) });

  return [
    {
      name: "list_keyboards",
      description:
        "List the Vial keyboards ViaLink sees: name, device path, USB VID:PID, VIA and Vial protocol versions, whether it is locked, and which one is open in ViaLink (the tools act on that one). Start here.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { title: "List keyboards", ...READ },
      run: () => host.listKeyboards(),
    },
    {
      name: "get_keyboard_info",
      description:
        "Facts about a keyboard: name, protocols, matrix size, layer count, layer names, layout options, encoders (knobs: index, side of the board, and the key next to each, which is likely its push button), which Vial features it has (tap dance, combos, macros, key overrides, QMK settings, lighting, layer names), lock state with the keys that unlock it, and undo history.",
      inputSchema: schema({}),
      annotations: { title: "Keyboard info", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const status = await kb.unlockStatus();
        const labels = kb.layoutLabels ?? [];
        const choices = kb.layoutChoices;
        return {
          name: kb.name,
          vid_pid: `${kb.queue.transport.info.vendorId.toString(16).padStart(4, "0")}:${kb.queue.transport.info.productId.toString(16).padStart(4, "0")}`,
          via_protocol: kb.viaProtocol,
          vial_protocol: kb.vialProtocol,
          uid: kb.uid.toString(),
          example_uid: kb.isExampleUid() || undefined,
          matrix: { rows: kb.rows, cols: kb.cols },
          keys: visiblePositions(kb).length,
          layers: Array.from({ length: kb.layers }, (_, l) => ({ layer: l, name: layerName(kb, l) })),
          encoders: encoderPlaces(kb),
          layout_options: labels.map((label, i) =>
            typeof label === "string"
              ? { option: label, value: choices[i] === 1 }
              : { option: label[0], choices: label.slice(1), chosen: label[1 + (choices[i] ?? 0)] },
          ),
          features: kb.activeExtensions.map((a) => a.extension.id),
          counts: {
            macros: macrosOf(kb)?.count ?? 0,
            tap_dances: tapDanceOf(kb)?.count ?? 0,
            combos: combosOf(kb)?.count ?? 0,
            key_overrides: keyOverridesOf(kb)?.count ?? 0,
          },
          lighting: kb.capabilities.lighting,
          locked: !status.unlocked,
          insecure_firmware: kb.insecure || undefined,
          unlock_keys: (await unlockKeys(kb)).map((k) => k.description),
          undo: kb.history.nextUndo?.label ?? null,
          redo: kb.history.nextRedo?.label ?? null,
        };
      },
    },
    {
      name: "get_keymap",
      description:
        "The whole keymap: every layer (with its name, on firmware that has layer names), each key by position index (reading order), matrix row/col, its keycode as a QMK expression (e.g. LT1(KC_SPACE)) and what it does in words, plus what each encoder (knob) sends per direction. Use get_layer for one layer with a picture of the layout.",
      inputSchema: schema({}),
      annotations: { title: "Get keymap", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        return {
          keyboard: kb.name,
          layers: Array.from({ length: kb.layers }, (_, layer) => ({
            layer,
            name: layerName(kb, layer),
            keys: layerKeys(kb, layer),
            ...(kb.encoderIndices.length > 0 ? { encoders: layerEncoders(kb, layer) } : {}),
          })),
        };
      },
    },
    {
      name: "get_layer",
      description:
        "One layer: a plain-text picture of the physical layout (one line per row, '|' between split halves) plus each key's position index, row/col, keycode and meaning, and what each encoder (knob) sends per direction.",
      inputSchema: schema({ layer: LAYER }, ["layer"]),
      annotations: { title: "Get layer", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const layer = int(args, "layer");
        checkLayer(kb, layer);
        return {
          layer,
          name: layerName(kb, layer),
          picture: layerGrid(kb, layer),
          keys: layerKeys(kb, layer),
          ...(kb.encoderIndices.length > 0 ? { encoders: layerEncoders(kb, layer) } : {}),
        };
      },
    },
    {
      name: "get_tap_dances",
      description:
        "Tap dance entries TD(0)…: the keycode on tap, hold, double tap and tap-then-hold, and the tapping term in ms.",
      inputSchema: schema({}),
      annotations: { title: "Get tap dances", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const td = tapDanceOf(kb);
        if (!td)
          return "This keyboard has no tap dance (needs Vial protocol 4+ and tap dance entries in the firmware).";
        const s = (c: number) => kb.keycodes.serialize(c);
        return {
          tap_dances: td.entries.map((e, index) => ({
            index,
            keycode: `TD(${index})`,
            on_tap: s(e.onTap),
            on_hold: s(e.onHold),
            on_double_tap: s(e.onDoubleTap),
            on_tap_hold: s(e.onTapHold),
            tapping_term_ms: e.tappingTerm,
          })),
        };
      },
    },
    {
      name: "get_combos",
      description:
        "Combos: up to four trigger keys pressed together and the output keycode. KC_NO means unused.",
      inputSchema: schema({}),
      annotations: { title: "Get combos", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const combos = combosOf(kb);
        if (!combos) return "This keyboard has no combos.";
        return {
          combos: combos.entries.map((e, index) => ({
            index,
            keys: e.slice(0, 4).map((c) => kb.keycodes.serialize(c)),
            output: kb.keycodes.serialize(e[4]),
            summary: describeCombo(kb.keycodes, e),
          })),
        };
      },
    },
    {
      name: "get_macros",
      description:
        "Macros M0…: each as a list of actions ({type: text, text}, {type: tap|down|up, keys: [...]}, {type: delay, delay: ms}), and how much of the macro memory is used.",
      inputSchema: schema({}),
      annotations: { title: "Get macros", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const macros = macrosOf(kb);
        if (!macros) return "This keyboard has no macros.";
        return {
          memory: { used_bytes: macros.buffer.length, total_bytes: macros.memory },
          macros: macros.macros.map((actions, index) => ({
            index,
            keycode: `M${index}`,
            actions: macroJson(actions),
          })),
        };
      },
    },
    {
      name: "get_key_overrides",
      description:
        "Key overrides: trigger key + modifiers replaced by another key, with the layers they apply on and their options (raw bit fields as in Vial).",
      inputSchema: schema({}),
      annotations: { title: "Get key overrides", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const ko = keyOverridesOf(kb);
        if (!ko) return "This keyboard has no key overrides.";
        const s = (c: number) => kb.keycodes.serialize(c);
        return {
          key_overrides: ko.entries.map((e, index) => ({
            index,
            enabled: (e.options & 0x80) !== 0,
            trigger: s(e.trigger),
            replacement: s(e.replacement),
            layers: Array.from({ length: 16 }, (_, l) => l).filter((l) => (e.layers >> l) & 1),
            trigger_mods: e.triggerMods,
            negative_mod_mask: e.negativeModMask,
            suppressed_mods: e.suppressedMods,
            options: e.options,
          })),
        };
      },
    },
    {
      name: "get_qmk_settings",
      description:
        "QMK settings the firmware exposes through Vial (tapping term, auto shift, combo term, …), grouped by tab.",
      inputSchema: schema({}),
      annotations: { title: "Get QMK settings", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const qs = qmkSettingsOf(kb);
        if (!qs) return "This keyboard exposes no QMK settings.";
        return {
          tabs: qs.tabs.map((tab) => ({
            tab: tab.name,
            settings: tab.fields.map((f) => ({
              qsid: f.qsid,
              title: f.title,
              type: f.type,
              value: f.type === "boolean" ? qs.isChecked(f) : qs.get(f.qsid),
              ...(f.min !== undefined ? { min: f.min, max: f.max } : {}),
            })),
          })),
          raw: Object.fromEntries(qs.qsids.map((q) => [`${q} ${qsidLabel(q)}`, qs.get(q)])),
        };
      },
    },
    {
      name: "get_lighting",
      description:
        "Lighting state: backlight, RGB underglow and VialRGB (effect, brightness, speed, hue, saturation), whichever the keyboard has.",
      inputSchema: schema({}),
      annotations: { title: "Get lighting", ...READ },
      run: async (args) => {
        const { kb } = await open(args);
        const light = lightingOf(kb);
        if (!light)
          return `This keyboard has no lighting Vial can control (definition says "${kb.capabilities.lighting}").`;
        const effectName = (kind: "rgblight" | "vialrgb", id: number) =>
          light.effects(kind).find((e) => e.id === id)?.name ?? String(id);
        return {
          kinds: light.kinds,
          backlight: light.backlight ?? undefined,
          rgblight: light.rgblight
            ? { ...light.rgblight, effect_name: effectName("rgblight", light.rgblight.effect) }
            : undefined,
          vialrgb: light.vialrgb
            ? {
                ...light.vialrgb,
                effect_name: effectName("vialrgb", light.vialrgb.effect),
                max_brightness: light.vialRgbInfo?.maxBrightness,
                effects: light.effects("vialrgb").map((e) => e.name),
              }
            : undefined,
        };
      },
    },
    {
      name: "export_vil",
      description: `Save the keyboard's current layout as a .vil file (readable by desktop Vial and ViaLink), plus a .vialink file next to it that also keeps ViaLink-only data such as layer names. Saves in ${host.dataFolder}, exports/, unless \`path\` is given. Set include_content to also return the .vil text.`,
      inputSchema: schema({
        path: { type: "string", description: "Where to write the .vil (absolute, or ~/…). Optional." },
        include_content: { type: "boolean", description: "Also return the .vil JSON text." },
      }),
      annotations: {
        title: "Export .vil",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      run: async (args) => {
        const { kb } = await open(args);
        const { vil, vialink } = files(kb);
        let saved: SavedLayout;
        try {
          saved =
            typeof args.path === "string" && args.path
              ? await host.writeLayout(
                  args.path.endsWith(".vil") ? args.path : `${args.path}.vil`,
                  vil,
                  vialink,
                )
              : await host.saveLayout("exports", `${stamp()}_${slug(kb.name)}`, vil, vialink);
        } catch (err) {
          throw new ToolError(
            `Could not save the layout: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return { saved, ...(args.include_content ? { content: vil } : {}) };
      },
    },

    // ── Writes ──
    {
      name: "set_key",
      description:
        "Change one key on one layer. Give the key as row+col or as the position index from get_keymap, and the new keycode as a QMK expression. Returns the keycode before and after. One undo step (undo_last). Only use when the user asked for this change.",
      inputSchema: schema(
        {
          layer: LAYER,
          row: { type: "integer", minimum: 0 },
          col: { type: "integer", minimum: 0 },
          index: {
            type: "integer",
            minimum: 0,
            description: "Position index from get_keymap (instead of row/col).",
          },
          keycode: KEYCODE,
        },
        ["layer", "keycode"],
      ),
      annotations: { title: "Set key", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const layer = int(args, "layer");
        checkLayer(kb, layer);
        const { row, col } = resolvePosition(kb, args);
        const code = parseKeycode(kb, args.keycode);
        const before = keyInfo(kb, kb.getKey(layer, row, col) ?? 0);
        const { backup } = await conn.guard.run(kb, {}, () => kb.setKey(layer, row, col, code));
        return withBackup(
          { layer, row, col, before, after: keyInfo(kb, kb.getKey(layer, row, col) ?? 0) },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "set_keys",
      description:
        "Change several keys at once, on any layers, as ONE undo step; all or nothing (if one write fails, the ones before it are put back). Every keycode is checked before anything is written. Prefer this over repeated set_key calls.",
      inputSchema: schema(
        {
          changes: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                layer: LAYER,
                row: { type: "integer", minimum: 0 },
                col: { type: "integer", minimum: 0 },
                index: { type: "integer", minimum: 0 },
                keycode: KEYCODE,
              },
              required: ["layer", "keycode"],
            },
          },
          label: { type: "string", description: "Name of the undo step, e.g. 'Vim arrows on layer 1'." },
        },
        ["changes"],
      ),
      annotations: { title: "Set keys", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        if (!Array.isArray(args.changes) || args.changes.length === 0)
          throw new ToolError("changes must be a non-empty list");
        const plan = (args.changes as Record<string, unknown>[]).map((c, i) => {
          const layer = int(c, "layer");
          checkLayer(kb, layer);
          const pos = resolvePosition(kb, c);
          return { layer, ...pos, code: parseKeycode(kb, c.keycode, `change ${i}`) };
        });
        const before = plan.map((p) => keyInfo(kb, kb.getKey(p.layer, p.row, p.col) ?? 0));
        const label = typeof args.label === "string" && args.label ? args.label : `Set ${plan.length} keys`;
        const { backup } = await conn.guard.run(kb, {}, () =>
          kb.history.atomic(label, async () => {
            for (const p of plan) await kb.setKey(p.layer, p.row, p.col, p.code);
          }),
        );
        return withBackup(
          {
            changed: plan.map((p, i) => ({
              layer: p.layer,
              row: p.row,
              col: p.col,
              before: before[i].keycode,
              after: keyInfo(kb, kb.getKey(p.layer, p.row, p.col) ?? 0),
            })),
          },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "set_encoders",
      description:
        "Change what turning the encoders (knobs, dials, rotary encoders) sends, per layer and direction. A direction left out keeps its keycode; to reverse a knob, give both directions swapped. KC_TRNS falls through to the layer below. All changes are ONE undo step, all or nothing, and every keycode is checked before anything is written. Take `encoder` from get_keyboard_info or get_layer, which also say which side of the board it is on. Pressing a knob is a normal key: change that with set_key.",
      inputSchema: schema(
        {
          changes: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                layer: LAYER,
                encoder: { type: "integer", minimum: 0, description: "Encoder index, 0-based." },
                counter_clockwise: { ...KEYCODE, description: `Turning left. ${KEYCODE.description}` },
                clockwise: { ...KEYCODE, description: `Turning right. ${KEYCODE.description}` },
              },
              required: ["layer", "encoder"],
              additionalProperties: false,
            },
          },
          label: { type: "string", description: "Name of the undo step, e.g. 'Volume on the left knob'." },
        },
        ["changes"],
      ),
      annotations: { title: "Set encoders (knobs)", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const indices = kb.encoderIndices;
        if (indices.length === 0) throw new ToolError("This keyboard has no encoders.");
        if (!Array.isArray(args.changes) || args.changes.length === 0)
          throw new ToolError("changes must be a non-empty list");
        const plan = (args.changes as Record<string, unknown>[]).map((c, i) => {
          if (!c || typeof c !== "object") throw new ToolError(`change ${i} must be an object`);
          const layer = int(c, "layer");
          checkLayer(kb, layer);
          const encoder = int(c, "encoder");
          if (!indices.includes(encoder))
            throw new ToolError(
              `Encoder ${encoder} does not exist: this keyboard has ${indices.join(", ")}.`,
            );
          const code = (name: string) =>
            c[name] === undefined ? undefined : parseKeycode(kb, c[name], `change ${i} ${name}`);
          const codes = [code("counter_clockwise"), code("clockwise")] as const;
          if (codes[0] === undefined && codes[1] === undefined)
            throw new ToolError(`change ${i} needs counter_clockwise, clockwise or both`);
          return { layer, encoder, codes };
        });
        const now = (p: (typeof plan)[number]) => ({
          counter_clockwise: keyInfo(kb, kb.getEncoder(p.layer, p.encoder, 0) ?? 0),
          clockwise: keyInfo(kb, kb.getEncoder(p.layer, p.encoder, 1) ?? 0),
        });
        const before = plan.map(now);
        const label =
          typeof args.label === "string" && args.label
            ? args.label
            : plan.length === 1
              ? `Set encoder ${plan[0].encoder} on layer ${plan[0].layer}`
              : `Set ${plan.length} encoders`;
        const { backup } = await conn.guard.run(kb, {}, () =>
          kb.history.atomic(label, async () => {
            for (const { layer, encoder, codes } of plan) {
              for (const direction of [0, 1] as const) {
                const code = codes[direction];
                if (code !== undefined) await kb.setEncoder(layer, encoder, direction, code);
              }
            }
          }),
        );
        return withBackup(
          {
            changed: plan.map((p, i) => ({
              layer: p.layer,
              encoder: p.encoder,
              before: before[i],
              after: now(p),
            })),
          },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "copy_layer",
      description:
        "Copy every key and encoder of one layer onto another (the target's keys are replaced; layer names firmware copies the name too). One undo step.",
      inputSchema: schema({ from: LAYER, to: LAYER, confirm: CONFIRM }, ["from", "to"]),
      annotations: { title: "Copy layer", ...DESTRUCTIVE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const from = int(args, "from");
        const to = int(args, "to");
        checkLayer(kb, from);
        checkLayer(kb, to);
        if (from === to) throw new ToolError("from and to are the same layer.");
        const plan = planPaste(kb, snapshotLayer(kb, from), to, "replace", true);
        const { backup } = await conn.guard.run(kb, { confirm: args.confirm === true }, async () => {
          const ext = await shareData(kb, from);
          const event = {
            source: "copy",
            target: to,
            mode: "replace",
            name: layerName(kb, from),
            ext,
          } as const;
          await pasteLayer(kb, event, plan.writes, `Copy layer ${from} to layer ${to}`);
        });
        return withBackup(
          {
            copied: `layer ${from} → layer ${to}`,
            keys_written: plan.writes.length,
            unchanged: plan.unchanged,
            ...(plan.selfReferences.length > 0
              ? {
                  skipped: plan.selfReferences.map(
                    (s) =>
                      `(${s.row}, ${s.col}) ${kb.keycodes.serialize(s.code)}: would point layer ${to} at itself`,
                  ),
                }
              : {}),
          },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "swap_layers",
      description: "Swap two layers' keys and encoders (and names, on layer-names firmware). One undo step.",
      inputSchema: schema({ a: LAYER, b: LAYER, confirm: CONFIRM }, ["a", "b"]),
      annotations: { title: "Swap layers", ...DESTRUCTIVE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const a = int(args, "a");
        const b = int(args, "b");
        checkLayer(kb, a);
        checkLayer(kb, b);
        const { backup } = await conn.guard.run(kb, { confirm: args.confirm === true }, () =>
          swapLayers(kb, a, b, `Swap layers ${a} and ${b}`),
        );
        return withBackup({ swapped: [a, b] }, backup, conn.guard.takeNotices());
      },
    },
    {
      name: "clear_layer",
      description:
        "Make every key and encoder of a layer transparent (KC_TRNS; KC_NO on layer 0), and remove its name on layer-names firmware. One undo step.",
      inputSchema: schema({ layer: LAYER, confirm: CONFIRM }, ["layer"]),
      annotations: { title: "Clear layer", ...DESTRUCTIVE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const layer = int(args, "layer");
        checkLayer(kb, layer);
        const { backup } = await conn.guard.run(kb, { confirm: args.confirm === true }, () =>
          clearLayer(kb, layer, `Clear layer ${layer}`),
        );
        return withBackup({ cleared: layer }, backup, conn.guard.takeNotices());
      },
    },
    {
      name: "set_tap_dance",
      description:
        "Change tap dance TD(index). Fields left out keep their current value. Use KC_NO for 'nothing'. One undo step.",
      inputSchema: schema(
        {
          index: { type: "integer", minimum: 0 },
          on_tap: KEYCODE,
          on_hold: KEYCODE,
          on_double_tap: KEYCODE,
          on_tap_hold: KEYCODE,
          tapping_term_ms: { type: "integer", minimum: 0, maximum: 65535 },
        },
        ["index"],
      ),
      annotations: { title: "Set tap dance", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const td = tapDanceOf(kb);
        if (!td) throw new ToolError("This keyboard has no tap dance.");
        const index = int(args, "index");
        if (index < 0 || index >= td.count)
          throw new ToolError(`TD(${index}) does not exist (0 to ${td.count - 1}).`);
        const before = { ...td.get(index) };
        const field = (name: string, current: number) =>
          args[name] === undefined ? current : parseKeycode(kb, args[name], name);
        const entry: TapDanceEntry = {
          onTap: field("on_tap", before.onTap),
          onHold: field("on_hold", before.onHold),
          onDoubleTap: field("on_double_tap", before.onDoubleTap),
          onTapHold: field("on_tap_hold", before.onTapHold),
          tappingTerm: int(args, "tapping_term_ms", true) ?? before.tappingTerm,
        };
        const { backup } = await conn.guard.run(kb, {}, () => td.set(index, entry));
        return withBackup(
          { index, before: td.describe(before), after: td.describe({ ...td.get(index) }) },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "set_combo",
      description:
        "Change combo `index`: 1 to 4 trigger keys (pressed together) and the output keycode. Pass keys: [] and output KC_NO to disable it. One undo step.",
      inputSchema: schema(
        {
          index: { type: "integer", minimum: 0 },
          keys: { type: "array", items: KEYCODE, maxItems: 4 },
          output: KEYCODE,
        },
        ["index", "keys", "output"],
      ),
      annotations: { title: "Set combo", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const combos = combosOf(kb);
        if (!combos) throw new ToolError("This keyboard has no combos.");
        const index = int(args, "index");
        if (index < 0 || index >= combos.count)
          throw new ToolError(`Combo ${index} does not exist (0 to ${combos.count - 1}).`);
        if (!Array.isArray(args.keys) || args.keys.length > 4)
          throw new ToolError("keys must be a list of up to 4 keycodes");
        const keys = args.keys.map((k, i) => parseKeycode(kb, k, `trigger key ${i}`));
        while (keys.length < 4) keys.push(0);
        const entry = [...keys, parseKeycode(kb, args.output, "output")] as ComboEntry;
        const before = describeCombo(kb.keycodes, combos.get(index));
        const { backup } = await conn.guard.run(kb, {}, () => combos.set(index, entry));
        return withBackup(
          { index, before, after: describeCombo(kb.keycodes, combos.get(index)) },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "set_macro",
      description:
        "Replace macro M(index) with a list of actions: {type: 'text', text}, {type: 'tap'|'down'|'up', keys: [keycodes]}, {type: 'delay', delay: ms}. An empty list clears it. Macros share one memory buffer; writing needs the keyboard unlocked. One undo step.",
      inputSchema: schema(
        {
          index: { type: "integer", minimum: 0 },
          actions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: { type: "string", enum: ["text", "tap", "down", "up", "delay"] },
                text: { type: "string" },
                keys: { type: "array", items: { type: "string" } },
                delay: { type: "integer", minimum: 0, maximum: 64000 },
              },
              required: ["type"],
            },
          },
        },
        ["index", "actions"],
      ),
      annotations: { title: "Set macro", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const macros = macrosOf(kb);
        if (!macros) throw new ToolError("This keyboard has no macros.");
        const index = int(args, "index");
        if (index < 0 || index >= macros.count)
          throw new ToolError(`M${index} does not exist (0 to ${macros.count - 1}).`);
        const actions = parseMacro(kb, args.actions);
        const all = macros.macros;
        const before = macroJson(all[index] ?? []);
        all[index] = actions;
        let data: Uint8Array;
        try {
          data = macros.serialize(all);
        } catch (err) {
          throw new ToolError(
            `This macro can't be encoded: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (data.length > macros.memory) {
          throw new ToolError(
            `The macros would need ${data.length} bytes; this keyboard has ${macros.memory}. Shorten them.`,
          );
        }
        const { backup } = await conn.guard.run(kb, {}, () => macros.writeBuffer(data));
        return withBackup(
          {
            index,
            before,
            after: macroJson(macros.macros[index] ?? []),
            memory: { used_bytes: macros.buffer.length, total_bytes: macros.memory },
          },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "set_layer_name",
      description:
        "Rename a layer. Only on keyboards running the Theis194 layer-names firmware (get_keyboard_info lists 'layer-names' in features). Needs the keyboard unlocked. Empty name removes it.",
      inputSchema: schema({ layer: LAYER, name: { type: "string" } }, ["layer", "name"]),
      annotations: { title: "Set layer name", ...WRITE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        const names = layerNamesOf(kb);
        if (!names)
          throw new ToolError(
            "This keyboard's firmware has no layer names (they need the Theis194 layer-names firmware).",
          );
        const layer = int(args, "layer");
        checkLayer(kb, layer);
        const before = names.get(layer);
        const { backup } = await conn.guard.run(kb, {}, () => names.set(layer, str(args, "name")));
        return withBackup({ layer, before, after: names.get(layer) }, backup, conn.guard.takeNotices());
      },
    },
    {
      name: "load_vil",
      description:
        "Load a .vil (Vial) or .vialink layout file onto the keyboard: keymap, encoders, layout options, and the tap dances, combos, macros, key overrides, QMK settings and layer names in it. Writes only what differs, as one undo step. Run with dry_run first to show the user what would change. A file saved from another keyboard (different uid) is refused unless allow_other_keyboard is true.",
      inputSchema: schema(
        {
          path: { type: "string", description: "Path to the .vil or .vialink file (absolute or ~/…)." },
          content: { type: "string", description: "The file's text, instead of a path." },
          dry_run: { type: "boolean", description: "Only list the changes; write nothing." },
          allow_other_keyboard: { type: "boolean" },
        },
        [],
      ),
      annotations: { title: "Load .vil", ...DESTRUCTIVE },
      run: async (args) => {
        const { kb, conn } = await open(args);
        let text: string;
        let source = "layout";
        if (typeof args.content === "string" && args.content) text = args.content;
        else if (typeof args.path === "string" && args.path) {
          try {
            ({ text, name: source } = await host.readLayout(args.path));
          } catch (err) {
            throw new ToolError(
              `Cannot read ${args.path}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } else throw new ToolError("Give path or content.");
        let plan: LayoutRestorePlan;
        try {
          plan = planFile(kb, text);
        } catch (err) {
          throw new ToolError(err instanceof Error ? err.message : String(err));
        }
        const summary = {
          changes: plan.ops.length,
          preview: plan.ops.slice(0, 60).map((op) => describeOp(kb, op)),
          ...(plan.ops.length > 60 ? { more: plan.ops.length - 60 } : {}),
          other_keyboard: plan.uidMismatch || undefined,
          unknown_keycodes: plan.unknownKeycodes.length > 0 ? plan.unknownKeycodes : undefined,
          ignored_entries: plan.ignoredEntries || undefined,
          skipped_features: plan.skippedFeatures.length > 0 ? plan.skippedFeatures : undefined,
          notes: [
            ...plan.notes,
            ...plan.turnOn.map((t) => `${t.name} is switched off in ViaLink; its data was not loaded.`),
          ],
        };
        if (args.dry_run) return { dry_run: true, ...summary };
        if (plan.uidMismatch && args.allow_other_keyboard !== true) {
          throw new ToolError(
            "This file was saved from a different keyboard (its uid differs). Nothing was written. " +
              "Check with the user, then call again with allow_other_keyboard: true.",
          );
        }
        if (plan.ops.length === 0) return { ...summary, result: "The keyboard already matches this layout." };
        const { backup } = await conn.guard.run(kb, {}, async () => {
          await applyVilRestore(kb, plan, undefined, `Load ${source}`);
          plan.afterApply();
        });
        return withBackup(
          { ...summary, result: `Wrote ${plan.ops.length} changes.` },
          backup,
          conn.guard.takeNotices(),
        );
      },
    },
    {
      name: "undo_last",
      description:
        "Undo the most recent change in ViaLink's undo history: a change made through these tools (one set_key, set_keys or set_encoders batch, layer operation, tap dance, combo, macro, rename or file load) or one the user made in ViaLink's window. Repeat to go further back. get_keyboard_info shows what undo and redo would do.",
      inputSchema: schema({}),
      annotations: {
        title: "Undo",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      run: async (args) => {
        const { kb, conn } = await open(args);
        if (!kb.history.canUndo) return "Nothing to undo.";
        const { result } = await conn.guard.run(kb, {}, () => kb.history.undo());
        return {
          undone: result?.label ?? null,
          next_undo: kb.history.nextUndo?.label ?? null,
          redo: kb.history.nextRedo?.label ?? null,
        };
      },
    },
    {
      name: "redo_last",
      description: "Redo the change undo_last most recently undid.",
      inputSchema: schema({}),
      annotations: {
        title: "Redo",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      run: async (args) => {
        const { kb, conn } = await open(args);
        if (!kb.history.canRedo) return "Nothing to redo.";
        const { result } = await conn.guard.run(kb, {}, () => kb.history.redo());
        return { redone: result?.label ?? null, next_undo: kb.history.nextUndo?.label ?? null };
      },
    },
    {
      name: "unlock",
      description:
        "Start Vial's unlock, which only completes while the USER physically holds the keyboard's unlock keys (get_keyboard_info lists them). Tell the user which keys to hold BEFORE calling; this waits up to timeout_seconds (default 30) for them. Needed for macros, layer names and QK_BOOT. Never call it unless the user asked to unlock or agreed to.",
      inputSchema: schema({ timeout_seconds: { type: "integer", minimum: 5, maximum: 120 } }),
      annotations: {
        title: "Unlock (user holds keys)",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      run: async (args) => {
        const { kb } = await open(args);
        const keys = await unlockKeys(kb);
        if (await kb.isUnlocked()) return "The keyboard is already unlocked.";
        const seconds = int(args, "timeout_seconds", true) ?? 30;
        const ok = await runUnlock(kb.queue, {
          scheduler: kb.scheduler,
          signal: AbortSignal.timeout(seconds * 1000),
        });
        if (!ok) {
          throw new ToolError(
            `Not unlocked within ${seconds} s. The user has to hold ${keys.map((k) => k.description).join(" + ")} until it completes.`,
          );
        }
        kb.setUnlocked(true);
        return "Unlocked. The keyboard stays unlocked until it is locked again or unplugged.";
      },
    },
    {
      name: "lock",
      description: "Lock the keyboard again (Vial's security lock), e.g. after macro or layer-name changes.",
      inputSchema: schema({}),
      annotations: {
        title: "Lock",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      run: async (args) => {
        const { kb } = await open(args);
        await kb.lock();
        return (await kb.isUnlocked())
          ? "The firmware stays unlocked (it was built with VIAL_INSECURE)."
          : "Locked.";
      },
    },
  ];
}
