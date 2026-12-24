// SPDX-License-Identifier: GPL-2.0-or-later
// The extensions the user loaded from files, kept in this browser
// (localStorage) with their source, so they run again on the next visit.
// Read at connect time, so it is synchronous. ViaLink-only.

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

function isManifest(x: unknown): x is ManifestInfo {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return (
    ["id", "name", "version", "description"].every((k) => typeof r[k] === "string") &&
    (r.view === null || typeof r.view === "string") &&
    typeof r.probe === "boolean" &&
    Array.isArray(r.network) &&
    r.network.every((n) => typeof n === "string")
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
    return Array.isArray(raw) ? raw.filter(isRecord) : [];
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
  return null;
}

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
