// SPDX-License-Identifier: GPL-2.0-or-later
// The demo keyboard for the MCP server (`--demo`): the same simulated KLOR as
// the app's demo (src/app/connection.ts demoTransport), with the layer-names
// firmware, a starter keymap and a little content in each Vial feature. The
// definition is inlined into the bundle (scripts/bundle_mcp.mjs turns the
// `?inline` import into a data: URL, as Vite does), so the bundle needs no
// fixtures folder.
//
// Unlike the app's demo it can start unlocked (`--demo`) or locked
// (`--demo=locked`), to try the unlock errors and the unlock tool; a locked
// demo "holds" its unlock keys once an unlock starts.

import klorDefinition from "../../fixtures/definitions/klor.vial.json.xz?inline";
import { DEMO_LAYER_NAMES, demoKeymap } from "../app/demoKeymap.ts";
import {
  CMD_VIA_VIAL_PREFIX,
  CMD_VIAL_UNLOCK_POLL,
  CMD_VIAL_UNLOCK_START,
} from "../core/protocol/constants.ts";
import { installAltRepeatKey } from "../core/sim/alt-repeat-key.ts";
import { installCombos } from "../core/sim/combos.ts";
import { installKeyOverrides } from "../core/sim/key-overrides.ts";
import { installLighting, simVialRgb } from "../core/sim/lighting.ts";
import { installMacroSimulator } from "../core/sim/macros.ts";
import { installQmkSettings } from "../core/sim/qmk-settings.ts";
import { SimulatedKeyboard } from "../core/sim/simulatedKeyboard.ts";
import { installTapDanceSimulator } from "../core/sim/tap-dance.ts";

/** The demo's device path in list_keyboards. */
export const DEMO_PATH = "demo:klor";

function dataUrlBytes(url: string): Uint8Array {
  const comma = url.indexOf(",");
  return new Uint8Array(Buffer.from(url.slice(comma + 1), "base64"));
}

export function demoKeyboard(options: { locked?: boolean } = {}): SimulatedKeyboard {
  const { keymap, encoders } = demoKeymap();
  const sim = new SimulatedKeyboard({
    info: { productName: "Klor (demo)", vendorId: 0xfc32, productId: 0x0287 },
    compressedDefinition: dataUrlBytes(klorDefinition),
    rows: 8,
    cols: 6,
    layers: 4,
    keymap,
    encoderCount: 2,
    encoders,
    macroCount: 16,
    macroBufferSize: 1024,
    dynamic: { tapDance: 4, combo: 8, keyOverride: 4, altRepeatKey: 4, featureFlags: 0b11 },
    layerNames: DEMO_LAYER_NAMES,
    unlocked: !options.locked,
    unlockKeys: [
      { row: 0, col: 3 },
      { row: 4, col: 3 },
    ],
  });
  installMacroSimulator(sim, {
    count: 16,
    memory: 1024,
    contents: new TextEncoder().encode("Hello from ViaLink\0"),
  });
  installTapDanceSimulator(sim, { count: 4, entries: [{ onTap: 0x29, onHold: 0x39 }] }); // Esc / Caps Lock
  installCombos(sim, { count: 8, entries: [[0x0d, 0x0e, 0, 0, 0x29]] }); // J + K = Esc
  installKeyOverrides(sim, { count: 4 });
  installAltRepeatKey(sim, { count: 4 });
  installQmkSettings(sim);
  installLighting(sim, { vialrgb: simVialRgb() });
  // Nobody can hold the keys of a simulated board: "hold" them once an unlock starts.
  sim.handlers.push((msg, board) => {
    if (msg[0] === CMD_VIA_VIAL_PREFIX && msg[1] === CMD_VIAL_UNLOCK_START) board.holdUnlockKeys();
    if (msg[0] === CMD_VIA_VIAL_PREFIX && msg[1] === CMD_VIAL_UNLOCK_POLL && board.unlocked) {
      board.holdUnlockKeys(false);
    }
    return false;
  });
  return sim;
}
