// SPDX-License-Identifier: GPL-2.0-or-later
// Layer names' public API, for code outside the extension folders (the MCP
// server). Only boards running the Theis194 layer-names firmware have them.

import type { Keyboard } from "../keyboard.ts";
import type { LayerNames } from "./layerNames.ts";

export type { LayerNames } from "./layerNames.ts";

/** The board's layer names, or null when the firmware has none (or the extension is off). */
export function layerNamesOf(kb: Keyboard): LayerNames | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "layer-names")?.state as LayerNames) ?? null;
}
