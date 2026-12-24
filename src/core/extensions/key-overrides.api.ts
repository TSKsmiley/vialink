// SPDX-License-Identifier: GPL-2.0-or-later
// Key overrides' public API, for code outside the extension folders (the MCP server).

import type { Keyboard } from "../keyboard.ts";
import type { KeyOverrides } from "./key-overrides.ts";

export type { KeyOverrides, KeyOverrideEntry } from "./key-overrides.ts";

/** The board's key overrides, or null when the extension isn't running. */
export function keyOverridesOf(kb: Keyboard): KeyOverrides | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "key-overrides")?.state as KeyOverrides) ?? null;
}
