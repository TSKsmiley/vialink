// SPDX-License-Identifier: GPL-2.0-or-later
// RMK key actions ↔ QMK keycodes (the v6 numbers of vial-gui's tables), so a
// Rynk keyboard's keymap can be shown and edited with ViaLink's keycode
// picker. ViaLink-only: RMK's own Vial support does the same job in firmware.
//
// What maps both ways:
// - KC_NO / KC_TRNS ↔ No / Transparent; a basic key (0x04-0xE7) ↔ Single(Key(Hid));
// - Ctrl+C style keys (QK_MODS) ↔ KeyWithModifier, a bare modifier set ↔ Modifier;
// - MO, TG, TO, DF, PDF, OSL, LM ↔ LayerOn, LayerToggle, LayerToggleOnly,
//   DefaultLayer, PersistentDefaultLayer, OneShotLayer, LayerOnWithModifier;
// - LT(l, kc) and MT(mods, kc) ↔ TapHold(key, LayerOn / Modifier) with the
//   default profile; OSM ↔ OneShotModifier; FN_MO13/23 ↔ TriLayerLower/Upper;
// - TD(n) ↔ Morse(n) (RMK's tap dance); M(n) ↔ TriggerMacro(n); USERnn ↔ User(n);
// - KC_GESC, QK_REPEAT_KEY, QK_BOOT, QK_REBOOT, QK_CLEAR_EEPROM, QK_CAPS_WORD_TOGGLE,
//   backlight and RGB keys ↔ their Special, KeyboardControl and Light actions.
// Consumer and system-control keys are read as the QMK key for the same
// usage (KC_VOLU for VolumeIncrement) and written as RMK's HID key of the
// same number, which RMK sends as a consumer key as QMK does.
// What doesn't map (TT, a TapHold with another profile or another tap, Tap,
// LayerOff, OneShotKey, mixed left and right modifiers, RMK's output, combo
// and debug controls) gives null: the caller keeps the RMK action as it is.

import { VERSION_TABLES } from "../keycodes/data.ts";
import {
  DEFAULT_PROFILE,
  isRmkHidUsage,
  KEYBOARD_ACTIONS,
  LIGHT_ACTIONS,
  SPECIAL_KEYS,
  type Action,
  type KeyAction,
  type Mods,
} from "./messages.ts";

const K = VERSION_TABLES[6].kc;

/** Light actions as QMK keycode names, in LIGHT_ACTIONS order (RgbModeTwinkle has none). */
const LIGHT_QMK = [
  "BL_ON",
  "BL_OFF",
  "BL_TOGG",
  "BL_DEC",
  "BL_INC",
  "BL_STEP",
  "BL_BRTG",
  "RGB_TOG",
  "RGB_MOD",
  "RGB_RMOD",
  "RGB_HUI",
  "RGB_HUD",
  "RGB_SAI",
  "RGB_SAD",
  "RGB_VAI",
  "RGB_VAD",
  "RGB_SPI",
  "RGB_SPD",
  "RGB_M_P",
  "RGB_M_B",
  "RGB_M_R",
  "RGB_M_SW",
  "RGB_M_SN",
  "RGB_M_K",
  "RGB_M_X",
  "RGB_M_G",
  "RGB_M_T",
  null,
];

const KEYBOARD_QMK: Partial<Record<(typeof KEYBOARD_ACTIONS)[number], string>> = {
  Bootloader: "QK_BOOT",
  Reboot: "QK_REBOOT",
  ClearEeprom: "QK_CLEAR_EEPROM",
  CapsWordToggle: "QK_CAPS_WORD_TOGGLE",
};

const SPECIAL_QMK: Record<(typeof SPECIAL_KEYS)[number], string> = {
  GraveEscape: "KC_GESC",
  Repeat: "QK_REPEAT_KEY",
};

/** Consumer usages that QMK has a basic keycode for (its own 0xA8-0xC1 range). */
const CONSUMER_TO_QMK: Record<number, number> = {
  0xe2: 0xa8, // Mute → KC_AUDIO_MUTE
  0xe9: 0xa9, // VolumeIncrement → KC_AUDIO_VOL_UP
  0xea: 0xaa, // VolumeDecrement
  0xb5: 0xab, // NextTrack → KC_MEDIA_NEXT_TRACK
  0xb6: 0xac, // PrevTrack
  0xb7: 0xad, // StopPlay → KC_MEDIA_STOP
  0xcd: 0xae, // PlayPause
  0xb8: 0xb0, // Eject → KC_MEDIA_EJECT
  0x18a: 0xb1, // Email → KC_MAIL
  0x192: 0xb2, // Calculator
  0x194: 0xb3, // LocalBrowser → KC_MY_COMPUTER
  0x221: 0xb4, // Search → KC_WWW_SEARCH
  0x223: 0xb5, // Home → KC_WWW_HOME
  0x224: 0xb6, // Back
  0x225: 0xb7, // Forward
  0x226: 0xb8, // Stop
  0x227: 0xb9, // Refresh
  0x22a: 0xba, // Bookmarks → KC_WWW_FAVORITES
  0xb3: 0xbb, // FastForward
  0xb4: 0xbc, // Rewind
  0x6f: 0xbd, // BrightnessUp
  0x70: 0xbe, // BrightnessDown
  0x19f: 0xbf, // ControlPanel
  0x1cb: 0xc0, // Assistant
  0x29f: 0xc1, // DesktopShowAllWindows → KC_MISSION_CONTROL
};

const SYSTEM_TO_QMK: Record<number, number> = { 0x81: 0xa5, 0x82: 0xa6, 0x83: 0xa7 };

/** QMK's 5-bit mods (Ctrl, Shift, Alt, GUI, right) → RMK's 8-bit ModifierCombination. */
export function rmkMods(qmk: number): Mods {
  const four = qmk & 0xf;
  return qmk & 0x10 ? four << 4 : four;
}

/** RMK's 8-bit modifiers → QMK's 5-bit form, or null when they mix left and right. */
export function qmkMods(rmk: Mods): number | null {
  const left = rmk & 0xf;
  const right = rmk >> 4;
  if (left && right) return null;
  return right ? 0x10 | right : left;
}

const hid = (usage: number): Action => ({ type: "Key", key: { page: "hid", usage } });
const single = (action: Action): KeyAction => ({ type: "Single", action });

const LAYER_BASES = [
  ["QK_MOMENTARY", "LayerOn"],
  ["QK_TOGGLE_LAYER", "LayerToggle"],
  ["QK_TO", "LayerToggleOnly"],
  ["QK_DEF_LAYER", "DefaultLayer"],
  ["QK_PERSISTENT_DEF_LAYER", "PersistentDefaultLayer"],
  ["QK_ONE_SHOT_LAYER", "OneShotLayer"],
] as const;

/** The RMK action for a QMK keycode, or null when RMK has none. */
export function qmkToAction(code: number): KeyAction | null {
  if (code === 0) return { type: "No" };
  if (code === 1) return { type: "Transparent" };
  if (code <= 0xff) return isRmkHidUsage(code) ? single(hid(code)) : null;
  if (code <= 0x1fff) {
    // QK_MODS: modifiers in bits 8-12, a basic key in 0-7.
    const mods = rmkMods(code >> 8);
    const key = code & 0xff;
    if (key === 0) return single({ type: "Modifier", mods });
    return isRmkHidUsage(key) ? single({ type: "KeyWithModifier", usage: key, mods }) : null;
  }
  if (code >= K.QK_MOD_TAP && code < K.QK_MOD_TAP + 0x2000) {
    const key = code & 0xff;
    if (!isRmkHidUsage(key)) return null;
    const mods = rmkMods((code >> 8) & 0x1f);
    return { type: "TapHold", tap: hid(key), hold: { type: "Modifier", mods }, profile: DEFAULT_PROFILE };
  }
  if (code >= K.QK_LAYER_TAP && code < K.QK_LAYER_TAP + 0x1000) {
    const key = code & 0xff;
    if (!isRmkHidUsage(key)) return null;
    const layer = (code >> 8) & 0xf;
    return { type: "TapHold", tap: hid(key), hold: { type: "LayerOn", layer }, profile: DEFAULT_PROFILE };
  }
  if (code >= K.QK_LAYER_MOD && code < K.QK_LAYER_MOD + 0x200) {
    const layer = (code - K.QK_LAYER_MOD) >> K.QMK_LM_SHIFT;
    return single({ type: "LayerOnWithModifier", layer, mods: rmkMods(code & K.QMK_LM_MASK) });
  }
  for (const [base, type] of LAYER_BASES) {
    if (code >= K[base] && code < K[base] + 0x20) return single({ type, layer: code - K[base] });
  }
  if (code >= K.QK_ONE_SHOT_MOD && code < K.QK_ONE_SHOT_MOD + 0x20) {
    return single({ type: "OneShotModifier", mods: rmkMods(code & 0x1f) });
  }
  if (code >= K.QK_TAP_DANCE && code < K.QK_TAP_DANCE + 0x100) return { type: "Morse", index: code & 0xff };
  if (code >= K.QK_MACRO && code < K.QK_MACRO + 0x100)
    return single({ type: "TriggerMacro", index: code & 0xff });
  if (code >= K.USER00 && code < K.USER00 + 0x100) return single({ type: "User", id: code - K.USER00 });
  if (code === K.FN_MO13) return single({ type: "TriLayerLower" });
  if (code === K.FN_MO23) return single({ type: "TriLayerUpper" });
  for (const key of SPECIAL_KEYS) if (K[SPECIAL_QMK[key]] === code) return single({ type: "Special", key });
  for (const action of KEYBOARD_ACTIONS) {
    const name = KEYBOARD_QMK[action];
    if (name && K[name] === code) return single({ type: "KeyboardControl", action });
  }
  const light = LIGHT_QMK.findIndex((name) => name !== null && K[name] === code);
  if (light >= 0) return single({ type: "Light", action: LIGHT_ACTIONS[light] });
  return null;
}

/** The QMK keycode of an action on its own, or null. */
function actionToQmk(a: Action): number | null {
  switch (a.type) {
    case "No":
      return 0;
    case "Key":
      if (a.key.page === "hid") return a.key.usage;
      return (a.key.page === "consumer" ? CONSUMER_TO_QMK : SYSTEM_TO_QMK)[a.key.usage] ?? null;
    case "Modifier": {
      const m = qmkMods(a.mods);
      return m === null || m === 0 ? null : m << 8;
    }
    case "KeyWithModifier": {
      const m = qmkMods(a.mods);
      return m === null ? null : (m << 8) | a.usage;
    }
    case "LayerOnWithModifier": {
      const m = qmkMods(a.mods);
      return m === null || a.layer > 15 ? null : K.QK_LAYER_MOD | (a.layer << K.QMK_LM_SHIFT) | m;
    }
    case "OneShotModifier": {
      const m = qmkMods(a.mods);
      return m === null ? null : K.QK_ONE_SHOT_MOD | m;
    }
    case "TriggerMacro":
      return K.QK_MACRO | a.index;
    case "User":
      return K.USER00 + a.id;
    case "TriLayerLower":
      return K.FN_MO13;
    case "TriLayerUpper":
      return K.FN_MO23;
    case "Special":
      return K[SPECIAL_QMK[a.key]];
    case "KeyboardControl": {
      const name = KEYBOARD_QMK[a.action];
      return name ? K[name] : null;
    }
    case "Light": {
      const name = LIGHT_QMK[LIGHT_ACTIONS.indexOf(a.action)];
      return name ? K[name] : null;
    }
    case "OneShotKey":
    case "LayerOff":
      return null;
    default: {
      const base = LAYER_BASES.find(([, type]) => type === a.type)?.[0];
      return base && a.layer < 0x20 ? K[base] + a.layer : null;
    }
  }
}

/** The QMK keycode of an RMK key action, or null when QMK has none. */
export function keyActionToQmk(k: KeyAction): number | null {
  switch (k.type) {
    case "No":
      return 0;
    case "Transparent":
      return 1;
    case "Morse":
      return K.QK_TAP_DANCE | k.index;
    case "Single":
      return actionToQmk(k.action);
    case "Tap":
      return null;
    case "TapHold": {
      if (k.profile !== DEFAULT_PROFILE || k.tap.type !== "Key" || k.tap.key.page !== "hid") return null;
      const key = k.tap.key.usage;
      if (k.hold.type === "LayerOn" && k.hold.layer < 16) return K.QK_LAYER_TAP | (k.hold.layer << 8) | key;
      if (k.hold.type === "Modifier") {
        const m = qmkMods(k.hold.mods);
        return m === null || m === 0 ? null : K.QK_MOD_TAP | (m << 8) | key;
      }
      return null;
    }
  }
}
