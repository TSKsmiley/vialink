// SPDX-License-Identifier: GPL-2.0-or-later
// Loaded extensions as ViaLink extensions: each file the user loaded (store.ts)
// becomes a "compatible" KeyboardExtension, which has no device access, and an
// AppExtension with its view. Its probe and its view run the file in a sandbox
// (sandbox.ts); the keyboard sees an ordinary extension. ViaLink-only.

import type { CompatibleExtension, KeyboardExtension } from "../../../core/extensions/types.ts";
import type { AppExtension, ExtensionPanel, PanelProps } from "../registry.tsx";
import { LoadedView } from "./LoadedView.tsx";
import { runHidden, type HiddenRunner } from "./sandbox.ts";
import { loadedRecords, type LoadedRecord } from "./store.ts";

interface Entry {
  record: LoadedRecord;
  core: CompatibleExtension<object>;
  ui: AppExtension;
}

const entries = new Map<string, Entry>();
/** Why a loaded extension's last probe failed, by id (shown in the Extensions dialog). */
const problems = new Map<string, string>();

let runner: HiddenRunner = runHidden;

/** Replaces the hidden runner (tests, which have no real frames). */
export function setHiddenRunnerForTests(next: HiddenRunner | null): void {
  runner = next ?? runHidden;
  entries.clear();
  problems.clear();
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function entryFor(record: LoadedRecord): Entry {
  const known = entries.get(record.id);
  if (known && known.record === record) return known;
  const core: CompatibleExtension<object> = {
    id: record.id,
    name: record.name,
    description: record.description,
    group: "compatible",
    async probe(ctx) {
      problems.delete(record.id);
      if (!record.probe) return {};
      try {
        return (await runner("probe", record.source, ctx, record.name)) === true ? {} : null;
      } catch (err) {
        problems.set(record.id, message(err));
        return null;
      }
    },
  };
  const panels: ExtensionPanel[] = record.view
    ? [
        {
          id: record.id,
          title: record.view,
          modern: true,
          Component: (props: PanelProps) => <LoadedView record={record} {...props} />,
        },
      ]
    : [];
  const entry = { record, core, ui: { id: record.id, panels } };
  entries.set(record.id, entry);
  return entry;
}

/** The loaded extensions, as extensions the keyboard can run. */
export function loadedExtensions(): KeyboardExtension<unknown>[] {
  return loadedRecords().map((r) => entryFor(r).core as KeyboardExtension<unknown>);
}

/** The loaded extensions' UI (their views). */
export function loadedUis(): AppExtension[] {
  return loadedRecords().map((r) => entryFor(r).ui);
}

/** The loaded extension `id`'s file and manifest, or undefined for a built-in one. */
export function loadedRecord(id: string): LoadedRecord | undefined {
  return loadedRecords().find((r) => r.id === id);
}

/** Why loaded extension `id` couldn't check the keyboard last time, or null. */
export function loadedProblem(id: string): string | null {
  return problems.get(id) ?? null;
}
