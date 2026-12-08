// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from "vitest";
import { KeycodeTable } from "../keycodes/table.ts";
import { keyActionToQmk, qmkMods, qmkToAction, rmkMods } from "./keycodes.ts";
import type { KeyAction } from "./messages.ts";

const table = new KeycodeTable({ vialProtocol: 6, layers: 16, macroCount: 16, tapDanceCount: 16 });
const q = (expr: string) => table.parse(expr);

describe("RMK actions ↔ QMK keycodes", () => {
  it("maps keycodes both ways", () => {
    const exprs = [
      "KC_NO",
      "KC_TRNS",
      "KC_A",
      "KC_ENTER",
      "KC_LSFT",
      "KC_RGUI",
      "KC_MS_UP",
      "KC_AUDIO_VOL_UP",
      "LCTL(KC_C)",
      "LCTL(LSFT(KC_ESC))",
      "RALT(KC_E)",
      "MO(1)",
      "TG(2)",
      "TO(3)",
      "DF(4)",
      "PDF(1)",
      "OSL(5)",
      "LM(2, MOD_LCTL)",
      "LT(1, KC_SPACE)",
      "LT(15, KC_A)",
      "LCTL_T(KC_A)",
      "RSFT_T(KC_ENTER)",
      "OSM(MOD_LSFT)",
      "TD(3)",
      "M5",
      "USER02",
      "FN_MO13",
      "FN_MO23",
      "KC_GESC",
      "QK_REPEAT_KEY",
      "QK_BOOT",
      "QK_REBOOT",
      "QK_CLEAR_EEPROM",
      "QK_CAPS_WORD_TOGGLE",
      "BL_TOGG",
      "RGB_TOG",
      "RGB_M_T",
    ];
    for (const expr of exprs) {
      const action = qmkToAction(q(expr));
      expect(action, expr).not.toBeNull();
      expect(keyActionToQmk(action!), expr).toBe(q(expr));
    }
  });

  it("builds the RMK actions RMK's own keymaps use", () => {
    expect(qmkToAction(q("LT(1, KC_SPACE)"))).toEqual({
      type: "TapHold",
      tap: { type: "Key", key: { page: "hid", usage: 0x2c } },
      hold: { type: "LayerOn", layer: 1 },
      profile: 0xff,
    });
    expect(qmkToAction(q("RCTL(KC_C)"))).toEqual({
      type: "Single",
      action: { type: "KeyWithModifier", usage: 0x06, mods: 0x10 },
    });
    expect(qmkToAction(q("TD(2)"))).toEqual({ type: "Morse", index: 2 });
    expect(qmkToAction(q("TT(1)"))).toBeNull();
  });

  it("reads consumer and system keys as QMK's keys for the same usage", () => {
    const consumer = (usage: number): KeyAction => ({
      type: "Single",
      action: { type: "Key", key: { page: "consumer", usage } },
    });
    expect(keyActionToQmk(consumer(0xe9))).toBe(q("KC_VOLU"));
    expect(keyActionToQmk(consumer(0xcd))).toBe(q("KC_MPLY"));
    expect(keyActionToQmk(consumer(0x21b))).toBeNull(); // AC Copy: no QMK basic key
    expect(
      keyActionToQmk({ type: "Single", action: { type: "Key", key: { page: "system", usage: 0x82 } } }),
    ).toBe(q("KC_SYSTEM_SLEEP"));
  });

  it("gives null for RMK actions QMK has no keycode for", () => {
    const none: KeyAction[] = [
      { type: "Tap", action: { type: "Key", key: { page: "hid", usage: 4 } } },
      {
        type: "TapHold",
        tap: { type: "Key", key: { page: "hid", usage: 4 } },
        hold: { type: "LayerOn", layer: 1 },
        profile: 2,
      },
      { type: "Single", action: { type: "LayerOff", layer: 1 } },
      { type: "Single", action: { type: "OneShotKey", usage: 4 } },
      { type: "Single", action: { type: "KeyWithModifier", usage: 4, mods: 0x11 } },
      { type: "Single", action: { type: "KeyboardControl", action: "OutputUsb" } },
      { type: "Single", action: { type: "Light", action: "RgbModeTwinkle" } },
    ];
    for (const action of none) expect(keyActionToQmk(action), JSON.stringify(action)).toBeNull();
  });

  it("converts modifier bits between QMK's 5-bit and RMK's 8-bit forms", () => {
    expect(rmkMods(0b00011)).toBe(0b0000_0011); // left Ctrl+Shift
    expect(rmkMods(0b10101)).toBe(0b0101_0000); // right Ctrl+Alt
    expect(qmkMods(0b0101_0000)).toBe(0b10101);
    expect(qmkMods(0b0001_0001)).toBeNull();
  });
});
