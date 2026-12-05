// SPDX-License-Identifier: GPL-2.0-or-later
import { useEffect, useMemo, useState } from "react";
import { APP_LEVEL_EXTENSIONS, BUILTIN_EXTENSIONS } from "../../core/extensions/index.ts";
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
import { markTurnedOn, shortcutConflicts } from "../extensions/registry.tsx";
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
  /** The extensions to list; every built-in one by default (tests pass their own). */
  extensions?: readonly KeyboardExtension<unknown>[];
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
  extensions = BUILTIN_EXTENSIONS,
  appExtensions = APP_LEVEL_EXTENSIONS,
  platform = currentPlatform(),
  onNotice = () => undefined,
}: Props) {
  useKeyboardVersion(keyboard);
  const [checking, setChecking] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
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
      else if (settingsOf) setSettingsOf(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, question, settingsOf]);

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

  const apply = async (changes: readonly SwitchChange[]) => {
    setQuestion(null);
    const next = switchedOff(disabled, changes);
    const turnedOn = changes.filter((c) => c.on).map((c) => c.id);
    if (turnedOn.length > 0) markTurnedOn(turnedOn);
    onChange(next);
    if (!keyboard) return;
    const exts = switchesFor(changes, extensions);
    setChecking(changes[0].on ? changes[0].id : null);
    try {
      await keyboard.setExtensionsEnabled(exts);
    } catch (err) {
      onError(`${nameOf(changes[0].id)}: ${errorMessage(err)}`);
    } finally {
      setChecking(null);
    }
  };

  const toggle = async (ext: KeyboardExtension<unknown>, on: boolean) => {
    let plan;
    if (!on) plan = planTurnOff(ext, extensions, disabled);
    else {
      setChecking(ext.id);
      try {
        plan = await planTurnOnFor(keyboard, ext, extensions, disabled);
      } catch (err) {
        onError(`${ext.name}: ${errorMessage(err)}`);
        return;
      } finally {
        setChecking(null);
      }
    }
    if (plan.question) setQuestion({ text: plan.question, changes: plan.changes });
    else await apply(plan.changes);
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
      case "unsupported":
        return "Not supported by this keyboard.";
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
            const items = extensions.filter((ext) => ext.group === group.id);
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
                            disabled={checking !== null || question !== null}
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
                          disabled={!available || checking !== null || question !== null}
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
