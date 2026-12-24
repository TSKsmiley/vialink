// SPDX-License-Identifier: GPL-2.0-or-later
// Tap dance's public API, for code outside the extension folders (the MCP
// server): the state's type and a way to find it on a keyboard. Code outside
// the extension folders may import an extension's *.api.ts, never the module.

import type { Keyboard } from "../keyboard.ts";
import type { TapDance } from "./tap-dance.ts";

export type { TapDance } from "./tap-dance.ts";
export type { TapDanceEntry } from "../protocol/tap-dance.ts";

/** The board's tap dance state, or null when the extension isn't running. */
export function tapDanceOf(kb: Keyboard): TapDance | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "tap-dance")?.state as TapDance) ?? null;
}
