// SPDX-License-Identifier: GPL-2.0-or-later
// The layer key editor, in the key inspector's Layer tab and the keycode
// picker's Layers tab: what the key does (Hold, Toggle, Switch to, Tap-toggle,
// One-shot, Set default), then which layer, then for Hold the key it sends
// when tapped (which makes MO(n) into LT(n, kc)). vial-gui shows the same
// keycodes as one flat grid (MO(0), MO(1), ..., TO(3), LT0(kc), ...); the
// keycodes and values here are the same ones, from KeycodeTable's "layers"
// group, only laid out differently.
//
// Choosing another behaviour for a key that already is a layer key rewrites it
// for the same layer at once (MO(2) → TG(2)); for any other key it only picks
// what the layer buttons assign, so several keys can be given the same kind of
// layer key one after another.

import { useState } from "react";
import type { Keycode, KeycodeTable } from "../../core/keycodes/table.ts";
import { KeySearch, keyText } from "../keymap/KeySearch.tsx";
import type { PickerInfo } from "./KeycodePicker.tsx";

/** A layer key's behaviour, by its QMK keycode (Hold is MO, or LT with a tap key). */
export type LayerBehaviour = "MO" | "TG" | "TO" | "TT" | "OSL" | "DF" | "PDF";
type Behaviour = LayerBehaviour;

interface BehaviourInfo {
  id: Behaviour;
  title: string;
  /** The QMK keycodes it makes. */
  qmk: string;
  about: string;
}

const BEHAVIOURS: readonly BehaviourInfo[] = [
  {
    id: "MO",
    title: "Hold",
    qmk: "MO · LT",
    about: "The layer is on while the key is held. With a tap key, a tap sends that key instead.",
  },
  { id: "TG", title: "Toggle", qmk: "TG", about: "Each tap turns the layer on or off." },
  {
    id: "TO",
    title: "Switch to",
    qmk: "TO",
    about: "Turns the layer on and every other layer off, except the default layer.",
  },
  {
    id: "TT",
    title: "Tap-toggle",
    qmk: "TT",
    about:
      "Works like Hold; tapping it several times in a row (5 unless QMK settings → Tapping Toggle says otherwise) turns the layer on until it is tapped again.",
  },
  {
    id: "OSL",
    title: "One-shot",
    qmk: "OSL",
    about: "Turns the layer on for the next key press only. Held, it works like Hold.",
  },
  {
    id: "DF",
    title: "Set default",
    qmk: "DF",
    about: "Makes the layer the default (base) layer until the keyboard is unplugged.",
  },
  {
    id: "PDF",
    title: "Default, saved",
    qmk: "PDF",
    about: "Makes the layer the default (base) layer and stores it, so it stays after unplugging.",
  },
];

/** What the layer group's other keycodes do; vial-gui gives the Fn keys no tooltip. */
const OTHER_ABOUT: Record<string, string> = {
  FN_MO13: "Layer 1 while held; layer 3 while held together with Fn2 (FN_MO23)",
  FN_MO23: "Layer 2 while held; layer 3 while held together with Fn1 (FN_MO13)",
};

const LT_RE = /^LT(\d+)\(kc\)$/;
const LAYER_RE = /^([A-Z]+)\((\d+)\)$/;

/** The layer keycodes of each action (MO, TG, ..., and LT), indexed by layer. */
function byAction(keycodes: readonly Keycode[]): Map<string, Map<number, Keycode>> {
  const out = new Map<string, Map<number, Keycode>>();
  for (const kc of keycodes) {
    const lt = LT_RE.exec(kc.qmk_id);
    const m = lt ? ["", "LT", lt[1]] : LAYER_RE.exec(kc.qmk_id);
    if (!m) continue;
    const layers = out.get(m[1]) ?? new Map<number, Keycode>();
    layers.set(Number(m[2]), kc);
    out.set(m[1], layers);
  }
  return out;
}

interface Props {
  table: KeycodeTable;
  /** The "layers" group's keycodes, as the picker got them (unsupported ones left out). */
  keycodes: readonly Keycode[];
  info?: PickerInfo;
  disabled: boolean;
  /** Keycode of the selected keys, or null when nothing is selected or they differ. */
  current: number | null;
  onPick: (code: number) => void;
  /** A layer's name as the keymap shows it; defaults to the board's layer names, "Base", "Layer n". */
  layerName?: (layer: number) => string;
  /**
   * The behaviour the layer buttons give a key that is not a layer key yet,
   * when the caller keeps it (the key inspector, so it outlives a tab change).
   */
  chosen?: LayerBehaviour | null;
  onChoose?: (behaviour: LayerBehaviour) => void;
}

/** Boards with at most this many layers show every layer as a button. */
const SHOW_ALL_LAYERS = 6;

/** A toggle-like button, as the key inspector's tabs. */
const chip = (pressed: boolean) =>
  "cursor-pointer rounded-lg border text-sm disabled:cursor-default disabled:opacity-50 " +
  (pressed
    ? "border-accent bg-accent-tint font-semibold"
    : "border-kumo-line bg-kumo-base hover:bg-kumo-tint");

export function LayerKeyBuilder({
  table,
  keycodes,
  info,
  disabled,
  current,
  onPick,
  layerName,
  ...props
}: Props) {
  const named = (layer: number) => info?.layerNames?.[layer]?.trim() || null;
  const nameOf = layerName ?? ((l: number) => named(l) ?? (l === 0 ? "Base" : `Layer ${l}`));
  const actions = byAction(keycodes);
  const available = BEHAVIOURS.filter((b) => actions.has(b.id));
  const others = keycodes.filter((kc) => !LT_RE.test(kc.qmk_id) && !LAYER_RE.test(kc.qmk_id));

  // The action and layer of the selected key, when it is a layer key. LT is Hold with a tap key.
  let currentKind: Behaviour | null = null;
  let currentLayer: number | null = null;
  let currentTap: number | null = null;
  if (current !== null) {
    for (const [action, layers] of actions) {
      for (const [layer, kc] of layers) {
        if (kc.masked ? (current & 0xff00) !== kc.value : current !== kc.value) continue;
        currentKind = action === "LT" ? "MO" : (action as Behaviour);
        currentLayer = layer;
        currentTap = action === "LT" ? current & 0xff || null : null;
      }
    }
  }

  const [ownChosen, setOwnChosen] = useState<Behaviour | null>(null);
  const chosen = props.onChoose ? (props.chosen ?? null) : ownChosen;
  const setChosen = props.onChoose ?? setOwnChosen;
  // A layer key shows its own behaviour (choosing another rewrites it, below);
  // other keys show the last chosen one, to assign several keys alike.
  const kind = currentKind ?? (chosen && actions.has(chosen) ? chosen : null) ?? available[0]?.id ?? null;
  const behaviour = available.find((b) => b.id === kind) ?? null;

  // Hold's tap key: LT's own, or the selected plain key, which becomes the tap key of the layer key.
  const tap =
    currentTap ??
    (currentKind === null && current !== null && table.isBasic(current) && current > 1 ? current : null);
  const lt = actions.get("LT");
  /** The keycode of a behaviour on a layer (Hold with a tap key: LT), or null when there is none. */
  const codeFor = (b: Behaviour, layer: number, tapKey: number | null): number | null => {
    const ltBase = lt?.get(layer)?.value;
    if (b === "MO" && tapKey !== null && ltBase !== undefined) return ltBase | (tapKey & 0xff);
    return actions.get(b)?.get(layer)?.value ?? null;
  };

  const choose = (b: Behaviour) => {
    setChosen(b);
    // A layer key changes behaviour on the same layer at once.
    if (currentLayer === null || b === currentKind) return;
    const code = codeFor(b, currentLayer, null);
    if (code !== null) onPick(code);
  };

  const layers = kind ? [...(actions.get(kind)?.keys() ?? [])] : [];
  // Buttons for the layers worth showing: in use, named, or the selected key's
  // target. The rest are one dropdown away, so 16 or 32 layers stay short.
  const shown =
    !info?.usedLayers || layers.length <= SHOW_ALL_LAYERS
      ? layers
      : layers.filter((l) => l === 0 || info.usedLayers?.has(l) || named(l) || l === currentLayer);
  const hidden = layers.filter((l) => !shown.includes(l));
  const pickLayer = (layer: number) => {
    const code = codeFor(kind!, layer, kind === "MO" ? tap : null);
    if (code !== null) onPick(code);
  };

  const held = currentKind === "MO" ? currentLayer : null;

  return (
    <div className="flex flex-col gap-4">
      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-2 text-sm font-semibold">Behaviour</legend>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-1.5">
          {available.map((b) => (
            <button
              key={b.id}
              type="button"
              aria-pressed={b.id === kind}
              disabled={disabled}
              onClick={() => choose(b.id)}
              className={`${chip(b.id === kind)} flex min-h-11 flex-col items-center justify-center px-2 py-1 leading-tight`}
            >
              <span>{b.title}</span>
              <span className="font-mono text-[11px] font-normal text-kumo-subtle">{b.qmk}</span>
            </button>
          ))}
        </div>
        {behaviour && <p className="m-0 text-sm text-kumo-subtle">{behaviour.about}</p>}
      </fieldset>

      {behaviour && (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 text-sm font-semibold">Layer</legend>
          <div className="flex flex-wrap items-center gap-1.5">
            {shown.map((layer) => {
              const isCurrent = kind === currentKind && layer === currentLayer;
              const name = named(layer);
              return (
                <button
                  key={layer}
                  type="button"
                  disabled={disabled}
                  aria-pressed={isCurrent}
                  aria-label={`${behaviour.title}: layer ${layer}${name ? ` (${name})` : ""}`}
                  title={table.serialize(codeFor(kind!, layer, kind === "MO" ? tap : null) ?? 0)}
                  onClick={() => pickLayer(layer)}
                  className={`${chip(isCurrent)} inline-flex min-h-10 items-center gap-1.5 px-3 py-1.5`}
                >
                  <span className="font-mono text-xs text-kumo-subtle">{layer}</span>
                  <span>{name ?? nameOf(layer)}</span>
                </button>
              );
            })}
            {hidden.length > 0 && (
              <select
                aria-label="Other layer"
                disabled={disabled}
                value=""
                onChange={(e) => pickLayer(Number(e.target.value))}
                className="min-h-10 rounded-lg border border-kumo-line bg-kumo-control px-2 text-sm"
              >
                <option value="" disabled>
                  Other layer…
                </option>
                {hidden.map((layer) => (
                  <option key={layer} value={layer}>
                    Layer {layer} (empty)
                  </option>
                ))}
              </select>
            )}
          </div>
        </fieldset>
      )}

      {kind === "MO" && (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 text-sm font-semibold">When tapped</legend>
          <p className="m-0 text-sm">
            {tap !== null ? (
              <>
                Sends <strong>{keyText(table, tap)}</strong>.{" "}
              </>
            ) : (
              "Nothing: the key only works when held. "
            )}
            {held === null && <span className="text-kumo-subtle">Choose a layer above first.</span>}
          </p>
          {held !== null &&
            (lt?.has(held) ? (
              <>
                <KeySearch
                  table={table}
                  label="Tap key"
                  basicOnly
                  disabled={disabled}
                  placeholder="Type a key: space, esc, a…"
                  onPick={(c) => onPick(codeFor("MO", held, c)!)}
                />
                {tap !== null && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onPick(codeFor("MO", held, null)!)}
                    className="cursor-pointer self-start border-0 bg-transparent p-0 text-sm text-accent-link underline"
                  >
                    Remove the tap key
                  </button>
                )}
              </>
            ) : (
              <p className="m-0 text-sm text-kumo-subtle">A tap key needs a layer from 0 to 15 (LT).</p>
            ))}
        </fieldset>
      )}

      {others.length > 0 && (
        <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
          <legend className="mb-2 text-sm font-semibold">Other layer keys</legend>
          <div className="flex flex-wrap gap-1.5">
            {others.map((kc) => {
              const about = OTHER_ABOUT[kc.qmk_id] ?? kc.tooltip;
              return (
                <button
                  key={kc.qmk_id}
                  type="button"
                  disabled={disabled}
                  aria-pressed={current === kc.value}
                  title={about ? `${kc.qmk_id}: ${about}` : kc.qmk_id}
                  onClick={() => onPick(kc.value)}
                  className={`${chip(current === kc.value)} min-h-10 px-3 py-1.5`}
                >
                  {kc.label.replace(/\n/g, " ")}
                </button>
              );
            })}
          </div>
        </fieldset>
      )}
    </div>
  );
}
