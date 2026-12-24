// SPDX-License-Identifier: GPL-2.0-or-later
// A picture of one layer as a standalone SVG file, for the MCP tool
// get_layer_image: the keyboard drawn as the app draws it (KeyboardView.tsx:
// KLE positions, rotated thumb clusters, layout options, encoders), with each
// key cap's label from the keycode table, so an AI app can show the user the
// layer instead of describing it. Plain strings, no DOM, so it runs anywhere
// the tools do. Colours are fixed (light keys on a white card): the file is
// opened outside ViaLink, where the app's theme isn't.

import { placeLayout, hasSecondRect } from "../core/definition/geometry.ts";
import type { PhysicalShape } from "../core/definition/definition.ts";
import type { Keyboard } from "../core/keyboard.ts";
import { KC_NO, KC_TRNS, layerKeyOf } from "../core/layerInfo.ts";

const U = 56; // pixels per key unit, as in KeyboardView
const GAP = 3;
const PAD = 16;
const TITLE = 34;

const STYLE = `
  .bg { fill: #ffffff; }
  .title { font: 600 16px system-ui, sans-serif; fill: #1f2328; }
  .key rect, .key circle { fill: #f3f4f6; stroke: #9ca3af; stroke-width: 1; }
  .key text { font-family: system-ui, sans-serif; fill: #1f2328; }
  .key .inner { fill: #57606a; }
  .key.trns rect, .key.trns circle { fill: #ffffff; stroke: #d1d5db; stroke-dasharray: 3 3; }
  .key.trns text { fill: #9ca3af; }
  .key.none rect, .key.none circle { fill: #e5e7eb; stroke: #d1d5db; }
  .key.none text { fill: #9ca3af; }
  .key.layer rect, .key.layer circle { fill: #e0ecff; stroke: #3b82f6; }
  .key.layer text { fill: #1d4ed8; }
  .dir { font: 11px system-ui, sans-serif; fill: #57606a; }
`;

function esc(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

const n = (v: number) => String(Math.round(v * 100) / 100);

/** A key cap's text lines, centred and shrunk to fit, as KeyboardView's KeyLabel. */
function label(x: number, y: number, w: number, h: number, text: string, inner: string | null): string {
  const lines = text.split("\n").filter((l, _i, all) => l !== "" || all.length === 1);
  const all = inner !== null ? [...lines, inner] : lines;
  const longest = Math.max(1, ...all.map((l) => [...l].length));
  const size = Math.max(8, Math.min(14, (w - 10) / (longest * 0.62), (h - 10) / (all.length * 1.25)));
  const startY = y + h / 2 - ((all.length - 1) * size * 1.15) / 2;
  const spans = all
    .map((line, i) => {
      const cls = inner !== null && i === all.length - 1 ? ` class="inner"` : "";
      return `<tspan x="${n(x + w / 2)}" y="${n(startY + i * size * 1.15)}"${cls}>${esc(line)}</tspan>`;
    })
    .join("");
  return `<text font-size="${n(size)}" text-anchor="middle" dominant-baseline="central">${spans}</text>`;
}

/** The class that colours a key: transparent, empty, layer key, or plain. */
function kind(kb: Keyboard, code: number): string {
  if (code === KC_TRNS) return "key trns";
  if (code === KC_NO) return "key none";
  if (layerKeyOf(kb.keycodes, kb.layers, code)) return "key layer";
  return "key";
}

/** The layer as an SVG document; `title` goes above the keyboard. */
export function layerSvg(kb: Keyboard, layer: number, title: string): string {
  const placed = placeLayout(kb.keys, kb.encoders, kb.layoutChoices);
  const transform = (s: PhysicalShape, shiftX: number, shiftY: number) =>
    `translate(${n(shiftX * U)} ${n(shiftY * U)}) rotate(${n(s.rotationAngle)} ${n(s.rotationX * U)} ${n(s.rotationY * U)})`;
  const capText = (code: number) => {
    if (code === KC_TRNS) return { text: "▽", inner: null };
    if (code === KC_NO) return { text: "", inner: null };
    const l = kb.keycodes.label(code);
    return { text: l.text, inner: l.inner };
  };

  const parts: string[] = [];
  for (const { shape: k, shiftX, shiftY } of placed.keys) {
    const code = kb.getKey(layer, k.row, k.col) ?? 0;
    const cap = capText(code);
    const rect = (x: number, y: number, w: number, h: number) =>
      `<rect x="${n(x * U + GAP)}" y="${n(y * U + GAP)}" width="${n(w * U - 2 * GAP)}" height="${n(h * U - 2 * GAP)}" rx="6"/>`;
    parts.push(
      `<g class="${kind(kb, code)}" transform="${transform(k, shiftX, shiftY)}">` +
        `<title>${esc(`${k.row},${k.col}: ${kb.keycodes.serialize(code)}`)}</title>` +
        (hasSecondRect(k) ? rect(k.x + k.x2, k.y + k.y2, k.width2, k.height2) : "") +
        rect(k.x, k.y, k.width, k.height) +
        label(k.x * U, k.y * U, k.width * U, k.height * U, cap.text, cap.inner) +
        `</g>`,
    );
  }
  for (const { shape: e, shiftX, shiftY } of placed.encoders) {
    const code = kb.getEncoder(layer, e.index, e.direction) ?? 0;
    const cap = capText(code);
    const cx = (e.x + e.width / 2) * U;
    const cy = (e.y + e.height / 2) * U;
    const r = (Math.min(e.width, e.height) * U) / 2 - GAP;
    parts.push(
      `<g class="${kind(kb, code)}" transform="${transform(e, shiftX, shiftY)}">` +
        `<title>${esc(`Encoder ${e.index} ${e.direction === 0 ? "counter-clockwise" : "clockwise"}: ${kb.keycodes.serialize(code)}`)}</title>` +
        `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}"/>` +
        `<text class="dir" x="${n(cx)}" y="${n(cy - r * 0.45)}" text-anchor="middle">${e.direction === 0 ? "↺" : "↻"}</text>` +
        label(e.x * U, e.y * U + 8, e.width * U, e.height * U, cap.text, cap.inner) +
        `</g>`,
    );
  }

  const width = Math.ceil(placed.width * U + 2 * PAD);
  const height = Math.ceil(placed.height * U + 2 * PAD + TITLE);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<style>${STYLE}</style>` +
    `<rect class="bg" width="100%" height="100%"/>` +
    `<text class="title" x="${PAD}" y="${PAD + 14}">${esc(title)}</text>` +
    `<g transform="translate(${PAD} ${PAD + TITLE})">${parts.join("")}</g>` +
    `</svg>\n`
  );
}
