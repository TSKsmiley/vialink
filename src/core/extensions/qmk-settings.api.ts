// SPDX-License-Identifier: GPL-2.0-or-later
// QMK settings' public API, for code outside the extension folders (the MCP server).

import type { Keyboard } from "../keyboard.ts";
import type { QmkSettings } from "./qmk-settings.ts";

export type { QmkSettings, QmkSettingField, QmkSettingsTab } from "./qmk-settings.ts";
export { qsidLabel } from "./qmk-settings.ts";

/** The board's QMK settings, or null when the extension isn't running. */
export function qmkSettingsOf(kb: Keyboard): QmkSettings | null {
  return (kb.activeExtensions.find((a) => a.extension.id === "qmk-settings")?.state as QmkSettings) ?? null;
}
