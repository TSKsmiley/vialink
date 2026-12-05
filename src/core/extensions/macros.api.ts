// SPDX-License-Identifier: GPL-2.0-or-later
// Macros' public API, for code outside the extension folders (the MCP server).

import type { Keyboard } from "../keyboard.ts";
import type { Macros } from "./macros.ts";

export type { Macros } from "./macros.ts";
export type { MacroAction } from "../protocol/macros.ts";
export { MacroError } from "./macros.ts";

/** The board's macros, or null when the extension isn't running. */
export function macrosOf(kb: Keyboard): Macros | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "macros")?.state as Macros) ?? null;
}
