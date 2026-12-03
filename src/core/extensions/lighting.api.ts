// SPDX-License-Identifier: GPL-2.0-or-later
// Lighting's public API, for code outside the extension folders (the MCP server).

import type { Keyboard } from "../keyboard.ts";
import type { Lighting } from "./lighting.ts";

export type { Lighting, LightingKind } from "./lighting.ts";

/** The board's lighting, or null when the extension isn't running. */
export function lightingOf(kb: Keyboard): Lighting | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "lighting")?.state as Lighting) ?? null;
}
