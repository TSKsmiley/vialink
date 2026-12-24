// SPDX-License-Identifier: GPL-2.0-or-later
// App-level extensions' UI parts and what ViaLink gives them: features of the
// app itself, not of a keyboard (core/extensions/types.ts, AppLevelExtension),
// such as the desktop app's MCP server. ViaLink-only.
//
// Decisions (issue #6, MCP server as an extension):
// - They follow the Extension API's shape, ctx in and hooks out, with an
//   app-level ctx: the platform, ctx.schedule (one app scheduler, tasks owned
//   by the extension and stopped with it) and ctx.notify. No board, keymap or
//   device: there may be no keyboard open.
// - `run(ctx)` is called while the extension is switched on and available on
//   this platform, with or without a keyboard; the function it returns stops
//   it (switched off, or the app closes the page).
// - `settings` is a view the Extensions dialog opens ("Settings…"), on or off,
//   inside an error boundary. It never gets the Keyboard.

import { useEffect, useMemo, useRef, type ComponentType } from "react";
import { APP_LEVEL_EXTENSIONS } from "../../core/extensions/index.ts";
import { availableOn } from "../../core/extensions/manifest.ts";
import type {
  AppLevelExtension,
  NotifyAccess,
  Platform,
  ScheduleAccess,
} from "../../core/extensions/types.ts";
import { Scheduler } from "../../core/scheduler.ts";
import { isDesktop } from "../desktop.ts";
import { mcpServerUi } from "./mcp-serverUi.tsx";

/** What an app-level extension's code gets from ViaLink. */
export interface AppLevelContext {
  /** Where ViaLink runs now. */
  readonly platform: Platform;
  /** Background work and delays; never your own timers. */
  readonly schedule: ScheduleAccess;
  readonly notify: NotifyAccess;
}

/** What an app-level extension's settings view gets. */
export interface AppLevelViewProps {
  ctx: AppLevelContext;
}

/** The UI part of an app-level extension (matched to its core manifest by id). */
export interface AppLevelUi {
  id: string;
  /** Starts the extension while it is on and available; returns how to stop it. */
  run?(ctx: AppLevelContext): () => void;
  /** A settings view, opened from the Extensions dialog. */
  settings?: { Component: ComponentType<AppLevelViewProps> };
}

export const APP_LEVEL_UI: readonly AppLevelUi[] = [mcpServerUi];

/** The UI part of app-level extension `id`, if it has one. */
export function appLevelUi(id: string): AppLevelUi | undefined {
  return APP_LEVEL_UI.find((ui) => ui.id === id);
}

/** Where ViaLink runs now. */
export function currentPlatform(): Platform {
  return isDesktop() ? "desktop" : "web";
}

/** The app's one scheduler for app-level extensions (keyboards have their own). */
const appScheduler = new Scheduler();

/** A ctx for app-level extension `ext`; its scheduled tasks belong to `owner`. */
export function appLevelContext(
  ext: AppLevelExtension,
  notify: NotifyAccess,
  owner: string = ext.id,
  platform: Platform = currentPlatform(),
): AppLevelContext {
  return {
    platform,
    notify,
    schedule: {
      every: (ms, fn, options) => appScheduler.every(ms, fn, { ...options, owner }),
      once: (ms, fn, options) => appScheduler.once(ms, fn, { ...options, owner }),
      idle: (fn, options) => appScheduler.idle(fn, { ...options, owner }),
    },
  };
}

/** Stops every task `owner` scheduled. */
export function stopAppLevelTasks(owner: string): void {
  appScheduler.stopOwner(owner);
}

/** The app-level extensions that should run: switched on and available here. */
export function runningAppLevel(
  disabled: ReadonlySet<string>,
  platform: Platform,
  extensions: readonly AppLevelExtension[] = APP_LEVEL_EXTENSIONS,
): AppLevelExtension[] {
  return extensions.filter((ext) => !disabled.has(ext.id) && availableOn(ext, platform));
}

/**
 * Runs the app-level extensions that are switched on and available, and stops
 * each one when it is switched off. Called once, by App.
 */
export function useAppLevelExtensions(disabled: ReadonlySet<string>, notify: NotifyAccess): void {
  const platform = currentPlatform();
  const ids = runningAppLevel(disabled, platform)
    .map((e) => e.id)
    .join(",");
  const running = useMemo(() => (ids ? ids.split(",") : []), [ids]);
  // The latest notify, without restarting the extensions when it changes.
  const latest = useRef(notify);
  useEffect(() => {
    latest.current = notify;
  });

  useEffect(() => {
    const stops = running.flatMap((id) => {
      const ext = APP_LEVEL_EXTENSIONS.find((e) => e.id === id);
      const ui = appLevelUi(id);
      if (!ext || !ui?.run) return [];
      const relay: NotifyAccess = {
        info: (m) => latest.current.info(m),
        error: (m) => latest.current.error(m),
      };
      try {
        const stop = ui.run(appLevelContext(ext, relay, id, platform));
        return [
          () => {
            stopAppLevelTasks(id);
            stop();
          },
        ];
      } catch (err) {
        relay.error(`${ext.name}: ${err instanceof Error ? err.message : String(err)}`);
        return [];
      }
    });
    return () => stops.forEach((stop) => stop());
  }, [running, platform]);
}
