// SPDX-License-Identifier: GPL-2.0-or-later
import { WarningIcon } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from "react";
import { APP_LEVEL_EXTENSIONS } from "../../core/extensions/index.ts";
import { availableOn } from "../../core/extensions/manifest.ts";
import type {
  AppLevelExtension,
  ExtensionGroup,
  KeyboardExtension,
  NotifyAccess,
  Platform,
} from "../../core/extensions/types.ts";
import type { Keyboard } from "../../core/keyboard.ts";
import { ExtensionErrorBoundary } from "../extensions/ErrorBoundary.tsx";
import { appLevelContext, appLevelUi, currentPlatform, stopAppLevelTasks } from "../extensions/appLevel.tsx";
import { loadedExtensions, loadedProblem, loadedRecord } from "../extensions/loaded/loaded.tsx";
import type { ManifestInfo } from "../extensions/loaded/runtime.ts";
import { readManifest as readFileManifest } from "../extensions/loaded/sandbox.ts";
import {
  keepRecord,
  loadedRecords,
  dependencyProblem,
  manifestProblem,
  MAX_SOURCE_BYTES,
  removeRecord,
  siteList,
  subscribeRecords,
  type LoadedRecord,
} from "../extensions/loaded/store.ts";
import { allExtensions, markTurnedOn, shortcutConflicts } from "../extensions/registry.tsx";
import {
  nameList,
  planTurnOff,
  planTurnOnFor,
  switchedOff,
  switchesFor,
  type SwitchChange,
} from "../extensions/switches.ts";
import { docsUrl } from "../docs.ts";
import { errorMessage, useKeyboardVersion } from "../hooks.ts";

const GROUPS: { id: Exclude<ExtensionGroup, "app">; title: string; hint: string; open: boolean }[] = [
  {
    id: "standard",
    title: "Standard Vial",
    hint: "Part of Vial itself. Shown when the keyboard's firmware was built with them.",
    open: false,
  },
  {
    id: "compatible",
    title: "Standard Vial compatible",
    hint: "Work with standard Vial firmware, but are ViaLink extras that desktop Vial does not show.",
    open: true,
  },
  {
    id: "nonstandard",
    title: "Non-standard Vial",
    hint: "Need firmware beyond standard Vial. Desktop Vial does not show these.",
    open: true,
  },
];

interface Props {
  disabled: Set<string>;
  onChange: (disabled: Set<string>) => void;
  keyboard: Keyboard | null;
  onError: (message: string) => void;
  onClose: () => void;
  /** The extensions to list; every built-in and loaded one by default (tests pass their own). */
  extensions?: readonly KeyboardExtension<unknown>[];
  /** Reads an extension file's manifest in a sandbox (tests pass a stand-in). */
  inspect?: (source: string, fileName: string) => Promise<ManifestInfo>;
  /** The app-level extensions to list; every built-in one by default. */
  appExtensions?: readonly AppLevelExtension[];
  /** Where ViaLink runs; decides which app-level extensions are available. */
  platform?: Platform;
  /** For app-level extensions' notices (their settings views' ctx.notify). */
  onNotice?: (message: string) => void;
}

/** "the desktop app", for an app-level extension's unavailable line. */
const PLATFORM_NAMES: Record<Platform, string> = {
  desktop: "the ViaLink desktop app",
  web: "the website",
};

interface Question {
  text: string;
  changes: readonly SwitchChange[];
}

/** An extension file read and checked, waiting for the user to load it. */
interface Offer {
  info: ManifestInfo;
  source: string;
  fileName: string;
  /** The loaded extension with the same id it would replace. */
  replaces: LoadedRecord | undefined;
}

const readManifest = async (source: string, fileName: string) =>
  (await readFileManifest(source, fileName)) as ManifestInfo;

/**
 * Turns built-in features on and off, in foldable groups (design board
 * "Extensions"): standard Vial features (folded at first), ViaLink extras that
 * work with standard Vial, and non-standard extensions (e.g. layer names). The choice is remembered in this
 * browser and applies to the connected keyboard right away.
 *
 * Switching one on or off asks first when it changes another extension too
 * (src/app/extensions/switches.ts): a requirement turned on with it, a running
 * conflicting extension turned off, or dependents turned off with it.
 */
export function ExtensionsDialog({
  disabled,
  onChange,
  keyboard,
  onError,
  onClose,
  extensions: given,
  inspect = readManifest,
  appExtensions = APP_LEVEL_EXTENSIONS,
  platform = currentPlatform(),
  onNotice = () => undefined,
}: Props) {
  useKeyboardVersion(keyboard);
  // A load or a removal changes the list.
  useSyncExternalStore(subscribeRecords, loadedRecords);
  const extensions = given ?? allExtensions();
  const [checking, setChecking] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [removing, setRemoving] = useState<LoadedRecord | null>(null);
  const [reading, setReading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const busy = checking !== null || question !== null || offer !== null || removing !== null || reading;
  /** The app-level extension whose settings view is open. */
  const [settingsOf, setSettingsOf] = useState<AppLevelExtension | null>(null);
  const active = new Set(keyboard?.activeExtensions.map((a) => a.extension.id) ?? []);
  const nameOf = (id: string) => extensions.find((e) => e.id === id)?.name ?? id;
  // A shortcut two switched-on extensions both want goes to the one loaded first.
  const conflicts = shortcutConflicts(extensions.filter((e) => !disabled.has(e.id)));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (question) setQuestion(null);
      else if (offer) setOffer(null);
      else if (removing) setRemoving(null);
      else if (settingsOf) setSettingsOf(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, question, offer, removing, settingsOf]);

  /** App-level extensions have no requirements or conflicts: the switch is all there is. */
  const toggleApp = (ext: AppLevelExtension, on: boolean) => {
    if (on) markTurnedOn([ext.id]);
    onChange(switchedOff(disabled, [{ id: ext.id, on }]));
  };

  const appStatus = (ext: AppLevelExtension): string | null => {
    if (!availableOn(ext, platform)) {
      return `Needs ${nameList(ext.platforms.map((p) => PLATFORM_NAMES[p]))}.`;
    }
    return disabled.has(ext.id) ? null : "On.";
  };

  if (settingsOf) {
    return (
      <AppLevelSettings
        ext={settingsOf}
        platform={platform}
        notify={{ info: onNotice, error: onError }}
        onBack={() => setSettingsOf(null)}
      />
    );
  }

  // `all` and `from` default to what this render shows; a load has just changed both.
  const apply = async (changes: readonly SwitchChange[], all = extensions, from = disabled) => {
    setQuestion(null);
    const next = switchedOff(from, changes);
    const turnedOn = changes.filter((c) => c.on).map((c) => c.id);
    if (turnedOn.length > 0) markTurnedOn(turnedOn);
    onChange(next);
    if (!keyboard) return;
    const exts = switchesFor(changes, all);
    setChecking(changes[0].on ? changes[0].id : null);
    try {
      await keyboard.setExtensionsEnabled(exts);
    } catch (err) {
      onError(`${all.find((e) => e.id === changes[0].id)?.name}: ${errorMessage(err)}`);
    } finally {
      setChecking(null);
    }
  };

  const toggle = async (ext: KeyboardExtension<unknown>, on: boolean, all = extensions, from = disabled) => {
    let plan;
    if (!on) plan = planTurnOff(ext, all, from);
    else {
      setChecking(ext.id);
      try {
        plan = await planTurnOnFor(keyboard, ext, all, from);
      } catch (err) {
        onError(`${ext.name}: ${errorMessage(err)}`);
        return;
      } finally {
        setChecking(null);
      }
    }
    if (plan.question) setQuestion({ text: plan.question, changes: plan.changes });
    else await apply(plan.changes, all, from);
  };

  /** Reads the chosen file and asks whether to load it. */
  const choose = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > MAX_SOURCE_BYTES) {
      onError(`${file.name} is too big for an extension (at most ${MAX_SOURCE_BYTES / 1024} KB).`);
      return;
    }
    setReading(true);
    try {
      const source = await file.text();
      const info = await inspect(source, file.name);
      const problem = manifestProblem(info) ?? dependencyProblem(info, extensions);
      if (problem) throw new Error(problem);
      setOffer({ info, source, fileName: file.name, replaces: loadedRecord(info.id) });
    } catch (err) {
      onError(`${file.name} can't be loaded: ${errorMessage(err)}`);
    } finally {
      setReading(false);
    }
  };

  /** Keeps the offered extension and turns it on (a replaced one starts afresh). */
  const load = async ({ info, source, fileName, replaces }: Offer) => {
    setOffer(null);
    try {
      keepRecord({ ...info, source, fileName, loadedAt: Date.now() });
    } catch (err) {
      onError(errorMessage(err));
      return;
    }
    const all = allExtensions();
    const ext = loadedExtensions().find((x) => x.id === info.id)!;
    // Off until its switch goes on below, which may ask first (it needs or conflicts with others).
    const off = new Set(disabled).add(ext.id);
    onChange(off);
    try {
      if (replaces) await keyboard?.setExtensionsEnabled([{ extension: ext, enabled: false }]);
    } catch (err) {
      onError(`${ext.name}: ${errorMessage(err)}`);
    }
    await toggle(ext, true, all, off);
  };

  /** Stops a loaded extension and forgets its file. */
  const remove = async (record: LoadedRecord) => {
    setRemoving(null);
    const ext = extensions.find((x) => x.id === record.id);
    try {
      if (keyboard && ext) await keyboard.setExtensionsEnabled([{ extension: ext, enabled: false }]);
    } catch (err) {
      onError(`${record.name}: ${errorMessage(err)}`);
    }
    removeRecord(record.id);
    if (disabled.has(record.id)) {
      const next = new Set(disabled);
      next.delete(record.id);
      onChange(next);
    }
  };

  const status = (ext: KeyboardExtension<unknown>): string | null => {
    if (checking === ext.id) return "Checking the keyboard…";
    if (disabled.has(ext.id)) return keyboard ? "Turned off." : null;
    const off = (ext.requires ?? []).filter((id) => disabled.has(id));
    if (!keyboard) return off.length > 0 ? `Needs ${nameList(off.map(nameOf))}.` : null;
    const s = keyboard.extensionStatus(ext.id);
    switch (s.kind) {
      case "active":
        return "Active on this keyboard.";
      case "unsupported": {
        const problem = loadedProblem(ext.id);
        return problem ? `Couldn't check this keyboard: ${problem}` : "Not supported by this keyboard.";
      }
      case "needs":
        return `Needs ${nameList(s.ids.map(nameOf))}.`;
      case "conflict":
        return `Not running: doesn't work with ${nameOf(s.with)}, which is on.`;
      case "off":
        return null;
    }
  };

  return (
    <div className="dialog-backdrop" role="presentation" onClick={onClose}>
      <div
        className="dialog dialog-scroll"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ext-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2 id="ext-title">Extensions</h2>
          <p className="hint">
            Turn features off to hide them. Click a section heading to fold it. Your choices are remembered in
            this browser; nothing is written to the keyboard, so this is not part of undo.
          </p>
          <p className="hint">
            Want to build one? Read{" "}
            <a href={docsUrl("extensions")} target="_blank" rel="noreferrer">
              Writing an extension
            </a>
            .
          </p>
        </div>
        <div className="dialog-body">
          {GROUPS.map((group) => {
            const items = extensions.filter((ext) => ext.group === group.id && !loadedRecord(ext.id));
            if (items.length === 0) return null;
            const on = items.filter((ext) => !disabled.has(ext.id)).length;
            return (
              <details
                key={group.id}
                open={group.open}
                className="extension-group"
                aria-labelledby={`ext-group-${group.id}`}
              >
                <summary>
                  <svg className="chev" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" />
                  </svg>
                  <h3 id={`ext-group-${group.id}`}>{group.title}</h3>
                  <span className="hint">
                    {on} of {items.length} on
                  </span>
                </summary>
                <p className="hint">{group.hint}</p>
                <ul className="extension-list">
                  {items.map((ext) => {
                    const line = status(ext);
                    return (
                      <li key={ext.id}>
                        <label>
                          <input
                            type="checkbox"
                            checked={!disabled.has(ext.id)}
                            disabled={busy}
                            onChange={(e) => void toggle(ext, e.target.checked)}
                          />
                          <strong>{ext.name}</strong>
                        </label>
                        <p className="hint">{ext.description}</p>
                        {ext.saves === "layout-file" && (
                          <p className="hint">Saves its data in layout files (.vialink).</p>
                        )}
                        {ext.firmware && (
                          <p className="hint">
                            Firmware:{" "}
                            <a href={ext.firmware.url} target="_blank" rel="noreferrer">
                              {ext.firmware.label}
                            </a>
                          </p>
                        )}
                        {conflicts
                          .filter((c) => c.refused === ext.name)
                          .map((c) => (
                            <p key={c.shortcut + c.command} className="hint">
                              {`“${c.command}” has no shortcut: ${c.shortcut} is taken by ${c.keptBy}.`}
                            </p>
                          ))}
                        {line && (
                          <p
                            className={`hint extension-status${active.has(ext.id) ? " on" : ""}`}
                            aria-live="polite"
                          >
                            {line}
                          </p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </details>
            );
          })}
          <LoadedSection
            items={extensions.filter((ext) => loadedRecord(ext.id))}
            disabled={disabled}
            busy={busy}
            reading={reading}
            status={status}
            active={active}
            onToggle={(ext, on) => void toggle(ext, on)}
            onLoad={() => fileInput.current?.click()}
            onRemove={setRemoving}
          />
          <input
            ref={fileInput}
            type="file"
            accept=".js,.mjs,text/javascript"
            hidden
            aria-label="Extension file"
            onChange={(e) => void choose(e)}
          />
          {appExtensions.length > 0 && (
            <details open className="extension-group" aria-labelledby="ext-group-app">
              <summary>
                <svg className="chev" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" />
                </svg>
                <h3 id="ext-group-app">ViaLink app</h3>
                <span className="hint">
                  {appExtensions.filter((ext) => !disabled.has(ext.id)).length} of {appExtensions.length} on
                </span>
              </summary>
              <p className="hint">
                Features of ViaLink itself, not of a keyboard: they run while they are on, with or without a
                keyboard open.
              </p>
              <ul className="extension-list">
                {appExtensions.map((ext) => {
                  const available = availableOn(ext, platform);
                  const line = appStatus(ext);
                  const hasSettings = available && !!appLevelUi(ext.id)?.settings;
                  return (
                    <li key={ext.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={available && !disabled.has(ext.id)}
                          disabled={!available || busy}
                          onChange={(e) => toggleApp(ext, e.target.checked)}
                        />
                        <strong>{ext.name}</strong>
                      </label>
                      <p className="hint">{ext.description}</p>
                      {line && (
                        <p
                          className={`hint extension-status${available && !disabled.has(ext.id) ? " on" : ""}`}
                          aria-live="polite"
                        >
                          {line}
                        </p>
                      )}
                      {hasSettings && (
                        <button className="self-start" onClick={() => setSettingsOf(ext)}>
                          Settings…
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
        </div>
        {question ? (
          <div
            className="dialog-actions extension-question"
            role="alertdialog"
            aria-label="Turn extensions on or off"
          >
            <p>{question.text}</p>
            <button onClick={() => setQuestion(null)}>No</button>
            <button className="primary" autoFocus onClick={() => void apply(question.changes)}>
              Yes
            </button>
          </div>
        ) : offer ? (
          <div
            className="dialog-actions extension-question"
            role="alertdialog"
            aria-label="Load an extension"
          >
            <div className="extension-offer">
              <p>
                <strong>
                  {offer.replaces
                    ? `Replace ${offer.replaces.name} ${offer.replaces.version} with version ${offer.info.version}?`
                    : `Load ${offer.info.name} ${offer.info.version}?`}
                </strong>
              </p>
              {offer.info.description && <p className="hint">{offer.info.description}</p>}
              <ul>
                {offer.info.group === "compatible" ? (
                  <>
                    <li>
                      It runs sealed off from ViaLink and can&rsquo;t send its own commands to the keyboard.
                    </li>
                    <li>
                      It can read the keyboard&rsquo;s layout and keymap and change keys. You can undo every
                      change it makes.
                    </li>
                  </>
                ) : (
                  <li>It can read the keyboard&rsquo;s layout and keymap and change keys.</li>
                )}
                {offer.info.view && <li>It adds &ldquo;{offer.info.view}&rdquo; to the editor.</li>}
                {offer.info.hooks.length > 0 && (
                  <li>
                    It joins in when you clear, swap, copy or paste layers, and can stop or change that.
                  </li>
                )}
                {offer.info.marks && <li>It can mark keys and layers in the editor.</li>}
                <li>It can keep its own data in layout files and in this browser.</li>
                {offer.info.network.length === 0 && <li>It isn&rsquo;t allowed on the internet.</li>}
              </ul>
              {asksPermission(offer.info) && <Permissions offer={offer} />}
            </div>
            {/* Allowing something takes a deliberate click: Enter cancels. */}
            <button autoFocus={asksPermission(offer.info)} onClick={() => setOffer(null)}>
              Cancel
            </button>
            <button
              className="primary"
              autoFocus={!asksPermission(offer.info)}
              onClick={() => void load(offer)}
            >
              {asksPermission(offer.info) ? "Allow and " : ""}
              {offer.replaces
                ? asksPermission(offer.info)
                  ? "replace"
                  : "Replace"
                : asksPermission(offer.info)
                  ? "load"
                  : "Load"}
            </button>
          </div>
        ) : removing ? (
          <div
            className="dialog-actions extension-question"
            role="alertdialog"
            aria-label="Remove an extension"
          >
            <p>
              Remove {removing.name}? It stops running and its view closes. What it saved in layout files
              stays in those files.
            </p>
            <button onClick={() => setRemoving(null)}>Cancel</button>
            <button className="primary" autoFocus onClick={() => void remove(removing)}>
              Remove
            </button>
          </div>
        ) : (
          <div className="dialog-actions">
            <button className="primary" onClick={onClose}>
              Done
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const asksPermission = (info: ManifestInfo) => info.group !== "compatible" || info.network.length > 0;

/** The permissions a file needs, behind a red triangle, and the question whether to allow them. */
function Permissions({ offer }: { offer: Offer }) {
  const device = offer.info.group !== "compatible";
  const both = device && offer.info.network.length > 0;
  return (
    <div className="extension-permissions" role="note" aria-label="Permissions">
      <WarningIcon weight="fill" size={28} aria-hidden="true" />
      <div>
        <p>
          <strong>
            {offer.info.name} needs {both ? "these permissions" : "this permission"}
          </strong>
        </p>
        {device && <DeviceWarning offer={offer} />}
        {offer.info.network.length > 0 && <NetworkWarning offer={offer} />}
        <p>Do you want to allow {both ? "them" : "it"}? Only load files from people you trust.</p>
      </div>
    </div>
  );
}

/** What letting a file send commands means; what's new when it replaces one. */
function DeviceWarning({ offer: { info, replaces } }: { offer: Offer }) {
  const before = replaces?.commands.map((c) => c.bytes.join()) ?? [];
  const isNew = replaces && replaces.group === "compatible";
  const added = replaces && !isNew ? info.commands.filter((c) => !before.includes(c.bytes.join())) : [];
  return (
    <p>
      <strong>Send commands to the keyboard.</strong> It can read and change everything Vial can, including
      macros, which may hold passwords, and you may not be able to undo what it changes.
      {info.commands.length > 0 && (
        <> It also sends commands of its own: {info.commands.map((c) => c.name).join(", ")}.</>
      )}
      {isNew && <> New in this version.</>}
      {added.length > 0 && <> New in this version: {added.map((c) => c.name).join(", ")}.</>}
    </p>
  );
}

/** What loading a file that uses the internet means; what's new when it replaces one. */
function NetworkWarning({ offer }: { offer: Offer }) {
  const before = offer.replaces?.network ?? [];
  const added = offer.info.network.filter((site) => !before.includes(site));
  return (
    <p>
      <strong>Use the internet.</strong> Its view connects to {siteList(offer.info.network)}, and anything it
      sees can go there: this keyboard&rsquo;s layout and keymap
      {offer.info.group === "compatible" ? "" : ", what it reads from the keyboard (macros too)"}, and the
      data it keeps.
      {offer.replaces && added.length > 0 && <> New in this version: {siteList(added)}.</>}
    </p>
  );
}

/**
 * The extensions loaded from files: each with its switch, where it came from
 * and Remove, then Load extension…. Always shown, so loading is easy to find.
 */
function LoadedSection({
  items,
  disabled,
  busy,
  reading,
  status,
  active,
  onToggle,
  onLoad,
  onRemove,
}: {
  items: readonly KeyboardExtension<unknown>[];
  disabled: Set<string>;
  busy: boolean;
  reading: boolean;
  status: (ext: KeyboardExtension<unknown>) => string | null;
  active: ReadonlySet<string>;
  onToggle: (ext: KeyboardExtension<unknown>, on: boolean) => void;
  onLoad: () => void;
  onRemove: (record: LoadedRecord) => void;
}) {
  const on = items.filter((ext) => !disabled.has(ext.id)).length;
  return (
    <details open className="extension-group" aria-labelledby="ext-group-loaded">
      <summary>
        <svg className="chev" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
        <h3 id="ext-group-loaded">Loaded from files</h3>
        {items.length > 0 && (
          <span className="hint">
            {on} of {items.length} on
          </span>
        )}
      </summary>
      <p className="hint">
        Extensions you load from a .js file. Each runs sealed off from ViaLink: it can read the layout and
        keymap and change keys, which you can undo. It sends commands to the keyboard or uses the internet
        only if its file asks to and you allow it when you load it.
      </p>
      {items.length > 0 && (
        <ul className="extension-list">
          {items.map((ext) => {
            const record = loadedRecord(ext.id)!;
            const line = status(ext);
            return (
              <li key={ext.id}>
                <div className="extension-row">
                  <label>
                    <input
                      type="checkbox"
                      checked={!disabled.has(ext.id)}
                      disabled={busy}
                      onChange={(e) => onToggle(ext, e.target.checked)}
                    />
                    <strong>{ext.name}</strong>
                    <span className="extension-version">{record.version}</span>
                  </label>
                  <button disabled={busy} onClick={() => onRemove(record)}>
                    Remove
                  </button>
                </div>
                {ext.description && <p className="hint">{ext.description}</p>}
                <p className="hint">
                  From {record.fileName}
                  {record.view ? `; adds “${record.view}” to the editor` : ""}
                  {record.group === "compatible" ? "" : "; can send commands to the keyboard"}
                  {record.network.length ? `; connects to ${siteList(record.network)}` : ""}.
                </p>
                {line && (
                  <p className={`hint extension-status${active.has(ext.id) ? " on" : ""}`} aria-live="polite">
                    {line}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="extension-load">
        <button disabled={busy} onClick={onLoad}>
          {reading ? "Reading the file…" : "Load extension…"}
        </button>
      </p>
    </details>
  );
}

/** An app-level extension's settings view, in the Extensions dialog's place, with its ctx. */
function AppLevelSettings({
  ext,
  platform,
  notify,
  onBack,
}: {
  ext: AppLevelExtension;
  platform: Platform;
  notify: NotifyAccess;
  onBack: () => void;
}) {
  const owner = `${ext.id}:settings`;
  const ctx = useMemo(() => appLevelContext(ext, notify, owner, platform), [ext, notify, owner, platform]);
  useEffect(() => () => stopAppLevelTasks(owner), [owner]);
  const View = appLevelUi(ext.id)?.settings?.Component;
  return (
    <div className="dialog-backdrop" role="presentation" onClick={onBack}>
      <div
        className="dialog dialog-scroll wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ext-settings-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2 id="ext-settings-title">{ext.name}</h2>
        </div>
        <div className="dialog-body">
          {View && (
            <ExtensionErrorBoundary name={ext.name}>
              <View ctx={ctx} />
            </ExtensionErrorBoundary>
          )}
        </div>
        <div className="dialog-actions">
          <button className="primary" onClick={onBack}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
