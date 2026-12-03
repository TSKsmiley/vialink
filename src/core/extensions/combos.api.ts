// SPDX-License-Identifier: GPL-2.0-or-later
// Combos' public API, for code outside the extension folders (the MCP server).

import type { Keyboard } from "../keyboard.ts";
import type { Combos } from "./combos.ts";

export type { Combos } from "./combos.ts";
export type { ComboEntry } from "../protocol/combos.ts";
export { describeCombo } from "./combos.ts";

/** The board's combos, or null when the extension isn't running. */
export function combosOf(kb: Keyboard): Combos | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "combos")?.state as Combos) ?? null;
}
