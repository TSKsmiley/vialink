// SPDX-License-Identifier: GPL-2.0-or-later
// Loaded extensions as ViaLink extensions: each file the user loaded (store.ts)
// becomes a KeyboardExtension of the group it asked for (only "compatible" ones load
// without a permission; the others may send commands, see types.ts), and an
// AppExtension with its view. Its core part (core.ts: probe, hooks, marks, tasks)
// and its view each run the file in a sandbox (sandbox.ts); the keyboard sees an
// ordinary extension. ViaLink-only.

import type { HostContext, KeyboardExtension } from "../../../core/extensions/types.ts";
import type { Decorations } from "../commands.ts";
import type { AppExtension, ExtensionPanel, PanelProps } from "../registry.tsx";
import { LoadedView } from "./LoadedView.tsx";
import { type CoreRun, hookHandlers, startCore } from "./core.ts";
import { openSandbox, type SandboxOpener } from "./sandbox.ts";
import { loadedRecords, type LoadedRecord } from "./store.ts";

interface Entry {
  record: LoadedRecord;
  core: KeyboardExtension<object>;
  ui: AppExtension;
}

const entries = new Map<string, Entry>();
/** Why a loaded extension's last probe failed, by id (shown in the Extensions dialog). */
const problems = new Map<string, string>();

let opener: SandboxOpener = openSandbox;

/** Replaces how core parts' sandboxes open (tests, which have no real frames). */
export function setSandboxOpenerForTests(next: SandboxOpener | null): void {
  opener = next ?? openSandbox;
  entries.clear();
  problems.clear();
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function entryFor(record: LoadedRecord): Entry {
  const known = entries.get(record.id);
  if (known && known.record === record) return known;
  const core = {
    id: record.id,
    name: record.name,
    description: record.description,
    group: record.group,
    ...(record.group === "nonstandard" && {
      commands: record.commands.map((c) => ({ ...c, reply: () => null })),
      firmware: record.firmware,
    }),
    requires: record.requires,
    optional: record.optional,
    conflicts: record.conflicts,
    hooks: hookHandlers(record),
    async probe(ctx: HostContext) {
      problems.delete(record.id);
      // A file with only a view has no core part to run.
      if (!record.probe && record.hooks.length === 0 && !record.marks) return {};
      try {
        return await startCore(opener, record, record.source, ctx);
      } catch (err) {
        problems.set(record.id, message(err));
        return null;
      }
    },
  } as KeyboardExtension<object>;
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
  const ui: AppExtension = {
    id: record.id,
    panels,
    ...(record.marks && {
      decorations: {
        keycap: ({ layer, row, col }, run) => run.marks.keycap[`${layer},${row},${col}`] ?? null,
        layerCard: (layer, run) => run.marks.layerCard[layer] ?? null,
      } satisfies Decorations<CoreRun> as Decorations,
    }),
  };
  const entry = { record, core, ui };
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
