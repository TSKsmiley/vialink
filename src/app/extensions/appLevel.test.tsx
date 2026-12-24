// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it } from "vitest";
import type { AppLevelExtension } from "../../core/extensions/types.ts";
import { MCP_SERVER_EXTENSION_ID } from "../../core/extensions/mcp-server.api.ts";
import { appLevelContext, appLevelUi, runningAppLevel, stopAppLevelTasks } from "./appLevel.tsx";
import { defaultOffIds, loadDisabledExtensions, saveDisabledExtensions } from "./registry.tsx";

const app = (id: string, platforms: AppLevelExtension["platforms"]): AppLevelExtension => ({
  id,
  name: id,
  description: "",
  group: "app",
  platforms,
});

afterEach(() => localStorage.clear());

describe("app-level extensions", () => {
  const desktopOnly = app("server", ["desktop"]);
  const everywhere = app("clock", ["web", "desktop"]);

  it("run when switched on and available on this platform", () => {
    const all = [desktopOnly, everywhere];
    expect(runningAppLevel(new Set(), "desktop", all).map((e) => e.id)).toEqual(["server", "clock"]);
    expect(runningAppLevel(new Set(), "web", all).map((e) => e.id)).toEqual(["clock"]);
    expect(runningAppLevel(new Set(["server"]), "desktop", all).map((e) => e.id)).toEqual(["clock"]);
  });

  it("the MCP server has a run hook and a settings view", () => {
    const ui = appLevelUi(MCP_SERVER_EXTENSION_ID);
    expect(typeof ui?.run).toBe("function");
    expect(ui?.settings?.Component).toBeTruthy();
  });

  it("ctx.schedule's tasks belong to the extension and stop with it", async () => {
    const ctx = appLevelContext(
      everywhere,
      { info: () => undefined, error: () => undefined },
      "clock",
      "web",
    );
    expect(ctx.platform).toBe("web");
    let ran = 0;
    ctx.schedule.once(5, () => void ran++, { name: "tick" });
    stopAppLevelTasks("clock");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toBe(0);
  });
});

describe("default-off switches", () => {
  it("the MCP server is off until switched on", () => {
    expect(defaultOffIds()).toContain(MCP_SERVER_EXTENSION_ID);
    expect(loadDisabledExtensions().has(MCP_SERVER_EXTENSION_ID)).toBe(true);
  });

  it("remember being switched on, and off again, next to other switches", () => {
    const defaults = ["server"];
    expect([...loadDisabledExtensions(defaults)]).toEqual(["server"]);

    saveDisabledExtensions(new Set(["macros"]), defaults); // server switched on
    expect([...loadDisabledExtensions(defaults)].sort()).toEqual(["macros"]);

    saveDisabledExtensions(new Set(["macros", "server"]), defaults); // and off again
    expect([...loadDisabledExtensions(defaults)].sort()).toEqual(["macros", "server"]);
  });

  it("keep settings saved before there were default-off extensions", () => {
    localStorage.setItem("vial-ts.disabledExtensions", JSON.stringify(["combos"]));
    expect([...loadDisabledExtensions(["server"])].sort()).toEqual(["combos", "server"]);
  });
});
