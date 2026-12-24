// SPDX-License-Identifier: GPL-2.0-or-later
// The extensions the user loaded from files, kept in this browser
// (localStorage) with their source, so they run again on the next visit.
// Read at connect time, so it is synchronous. ViaLink-only.

import { findCycle } from "../../../core/extensions/manifest.ts";
import type { KeyboardExtension } from "../../../core/extensions/types.ts";
import { CMD_VIA_VIAL_PREFIX, CMD_VIAL_DYNAMIC_ENTRY_OP } from "../../../core/protocol/constants.ts";
import { isStandardCommand } from "../../../core/protocol/standard.ts";
import { LOADED_HOOKS } from "./core.ts";
import type { ManifestInfo } from "./runtime.ts";

/** A loaded extension: what its file says about itself, and the file. */
export interface LoadedRecord extends ManifestInfo {
  source: string;
  fileName: string;
  /** When it was loaded (ms since 1970); a new load of the same id replaces it. */
  loadedAt: number;
}

/** Largest extension file ViaLink keeps. */
export const MAX_SOURCE_BYTES = 512 * 1024;

const KEY = "vialink.loadedExtensions";

let records: LoadedRecord[] | null = null;
const listeners = new Set<() => void>();

/** What a file kept by an earlier version of the loader didn't say. */
const NOTHING_MORE = {
  requires: [],
  optional: [],
  conflicts: [],
  hooks: [],
  marks: false,
  group: "compatible",
  commands: [],
  firmware: null,
};

function isManifest(x: unknown): x is ManifestInfo {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return (
    ["id", "name", "version", "description"].every((k) => typeof r[k] === "string") &&
    (r.view === null || typeof r.view === "string") &&
    typeof r.probe === "boolean" &&
    Array.isArray(r.network) &&
    r.network.every((n) => typeof n === "string") &&
    [r.requires, r.optional, r.conflicts].every(
      (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"),
    ) &&
    Array.isArray(r.hooks) &&
    r.hooks.every(
      (h: { hook?: unknown; phase?: unknown } | null) =>
        !!h && typeof h.hook === "string" && ["before", "filter", "after"].includes(h.phase as string),
    ) &&
    typeof r.marks === "boolean" &&
    ["compatible", "standard", "nonstandard"].includes(r.group as string) &&
    Array.isArray(r.commands) &&
    r.commands.every(
      (c: { name?: unknown; kind?: unknown; bytes?: unknown } | null) =>
        !!c &&
        typeof c.name === "string" &&
        (c.kind === "read" || c.kind === "write") &&
        Array.isArray(c.bytes) &&
        c.bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 0xff),
    ) &&
    (r.firmware === null ||
      (typeof r.firmware === "object" &&
        Object.values(r.firmware as object).every((v) => typeof v === "string")))
  );
}

function isRecord(x: unknown): x is LoadedRecord {
  if (!isManifest(x)) return false;
  const r = x as Partial<LoadedRecord>;
  return typeof r.source === "string" && typeof r.fileName === "string" && typeof r.loadedAt === "number";
}

function read(): LoadedRecord[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(raw)
      ? (raw as object[]).map((r): unknown => ({ ...NOTHING_MORE, ...r })).filter(isRecord)
      : [];
  } catch {
    return [];
  }
}

function write(next: LoadedRecord[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch (err) {
    if (err instanceof DOMException && err.name === "QuotaExceededError") {
      throw new Error("This browser's storage for ViaLink is full, so the extension can't be kept.", {
        cause: err,
      });
    }
    // Storage blocked (private window etc.): kept for this page only.
  }
  records = next;
  for (const fn of [...listeners]) fn();
}

/** The loaded extensions, oldest first. */
export function loadedRecords(): readonly LoadedRecord[] {
  return (records ??= read());
}

/** Keeps `record`, replacing a loaded extension with the same id. Throws when storage is full. */
export function keepRecord(record: LoadedRecord): void {
  const list = loadedRecords().filter((r) => r.id !== record.id);
  write([...list, record]);
}

export function removeRecord(id: string): void {
  write(loadedRecords().filter((r) => r.id !== id));
}

/** Calls `fn` after the list changed; returns a function that stops it. */
export function subscribeRecords(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Forgets the cached list (tests). */
export function resetRecordsForTests(): void {
  records = null;
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/;

/** A built-in or a loaded extension's id. */
const ANY_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

/**
 * What is wrong with a manifest, or null. A loaded extension's id has a dot
 * ("yourname.key-memos"); built-in ids never do, so the two can't clash.
 */
export function manifestProblem(info: ManifestInfo): string | null {
  // The answer comes from the sandbox, so its types aren't certain either.
  if (!isManifest(info)) return "The file's description of the extension is malformed.";
  if (!ID.test(info.id) || info.id.length > 64) {
    return `The id "${info.id.slice(0, 64)}" must be lowercase words joined by dots, like "yourname.key-memos".`;
  }
  if (info.name.length > 60) return "The name is longer than 60 characters.";
  if (!/^[\w.+-]{1,20}$/.test(info.version))
    return `The version "${info.version.slice(0, 20)}" isn't a version.`;
  if (info.description.length > 300) return "The description is longer than 300 characters.";
  if (info.view !== null && info.view.length > 40) return "The view's title is longer than 40 characters.";
  if (info.network.length > MAX_SITES) return `It asks for more than ${MAX_SITES} sites on the internet.`;
  for (const site of info.network) {
    if (!isSite(site)) {
      return `"${site.slice(0, 80)}" in network isn't a site like "https://api.example.com" (https, no path, no wildcards).`;
    }
  }
  const { requires, optional, conflicts } = info;
  for (const [field, ids] of Object.entries({ requires, optional, conflicts })) {
    if (ids.length > MAX_IDS) return `It lists more than ${MAX_IDS} extensions in ${field}.`;
    if (ids.includes(info.id)) return `It lists itself in ${field}.`;
    const bad = ids.find((id) => !ANY_ID.test(id) || id.length > 64);
    if (bad !== undefined) return `"${bad.slice(0, 64)}" in ${field} isn't an extension's id.`;
  }
  const both = requires.find((id) => conflicts.includes(id));
  if (both) return `It both requires and conflicts with "${both}".`;
  if (info.hooks.length > MAX_HOOKS) return `It handles more than ${MAX_HOOKS} hooks.`;
  for (const { hook, phase } of info.hooks) {
    if (!Object.hasOwn(LOADED_HOOKS, hook)) {
      return `"${hook.slice(0, 64)}" isn't a hook it can handle (${Object.keys(LOADED_HOOKS).join(", ")}).`;
    }
    if (LOADED_HOOKS[hook] === null && phase !== "after") return `${hook} has only an after phase.`;
    const owner = hook.slice(0, hook.indexOf("."));
    if (owner !== "layer" && !requires.includes(owner) && !optional.includes(owner)) {
      return `It handles ${hook} without listing "${owner}" in requires or optional.`;
    }
  }
  return commandsProblem(info);
}

/**
 * VIA commands a file may not declare, whatever the user allows: each wipes
 * settings or stops the keyboard, and ViaLink itself never sends them. (via.h:
 * keymap reset, EEPROM reset, jump to bootloader, macro reset.)
 */
const NEVER: readonly number[] = [0x06, 0x0a, 0x0b, 0x10];
const MAX_COMMANDS = 32;

function commandsProblem({ group, commands, firmware }: ManifestInfo): string | null {
  if (group !== "nonstandard") {
    return commands.length > 0 ? 'Only a "nonstandard" extension declares commands.' : null;
  }
  if (!firmware || !firmware.label || !/^https:\/\/[^\s]+$/.test(firmware.url)) {
    return 'A "nonstandard" extension needs firmware: { label, url }, with an https link.';
  }
  if (commands.length === 0) return 'A "nonstandard" extension declares its commands.';
  if (commands.length > MAX_COMMANDS) return `It declares more than ${MAX_COMMANDS} commands.`;
  for (const { name, bytes } of commands) {
    const what = `Its command "${name.slice(0, 60)}"`;
    if (!name || name.length > 60) return "A command's name must be 1 to 60 characters.";
    // Enough bytes to tell the command: FE is Vial's prefix, FE 0D its dynamic entries.
    const needed = bytes[0] !== CMD_VIA_VIAL_PREFIX ? 1 : bytes[1] !== CMD_VIAL_DYNAMIC_ENTRY_OP ? 2 : 3;
    if (bytes.length < needed || bytes.length > 32)
      return `${what} needs the ${needed} bytes that identify it.`;
    if (NEVER.includes(bytes[0])) return `${what} would reset the keyboard; extensions can't send that.`;
    if (isStandardCommand(new Uint8Array([...bytes, 0, 0, 0]))) {
      return `${what} is a standard Vial command; don't declare it.`;
    }
  }
  return null;
}

/**
 * Why `info` can't join the extensions in `others`, or null: extensions that need
 * each other in a circle can't be started.
 */
export function dependencyProblem(
  info: ManifestInfo,
  others: readonly KeyboardExtension<unknown>[],
): string | null {
  const cycle = findCycle([
    ...others.filter((e) => e.id !== info.id),
    {
      id: info.id,
      requires: info.requires,
      optional: info.optional,
    } as unknown as KeyboardExtension<unknown>,
  ]);
  return cycle ? `It and other extensions need each other in a circle: ${cycle.join(" → ")}.` : null;
}

const MAX_IDS = 16;
const MAX_HOOKS = 16;

/** Most sites one extension may connect to. */
export const MAX_SITES = 8;

/** "https://host" or "https://host:port", exactly as the browser writes an origin. */
function isSite(site: string): boolean {
  let url: URL;
  try {
    url = new URL(site);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.origin === site &&
    /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/.test(url.hostname)
  );
}

/** "api.example.com and example.org" for people to read. */
export function siteList(sites: readonly string[]): string {
  const names = sites.map((site) => site.replace(/^https:\/\//, ""));
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
