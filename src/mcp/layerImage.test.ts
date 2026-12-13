// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Keyboard } from "../core/keyboard.ts";
import { SimulatedKeyboard } from "../core/sim/simulatedKeyboard.ts";
import { RequestQueue } from "../core/transport/queue.ts";
import { placeLayout } from "../core/definition/geometry.ts";
import { layerSvg } from "./layerImage.ts";

async function klor() {
  const sim = new SimulatedKeyboard({
    compressedDefinition: new Uint8Array(
      readFileSync(resolve(process.cwd(), "fixtures/definitions/klor.vial.json.xz")),
    ),
    rows: 8,
    cols: 6,
    layers: 4,
    keymap: [[[0x00, 0x04, 0x05]]],
  });
  await sim.open();
  return Keyboard.load(new RequestQueue(sim, { retryDelayMs: 0 }));
}

describe("layerSvg", () => {
  it("draws every visible key with its label and class", async () => {
    const kb = await klor();
    await kb.setKey(0, 0, 1, kb.keycodes.parse("KC_A"));
    await kb.setKey(0, 0, 2, kb.keycodes.parse("MO(1)"));
    await kb.setKey(0, 0, 3, kb.keycodes.parse("KC_TRNS"));
    const svg = layerSvg(kb, 0, "Klor · layer 0 · <Base>");

    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="\d+" height="\d+"/);
    expect(svg).toContain("Klor · layer 0 · &lt;Base&gt;");
    const placed = placeLayout(kb.keys, kb.encoders, kb.layoutChoices);
    expect((svg.match(/<g class="key[ "]/g) ?? []).length).toBe(placed.keys.length + placed.encoders.length);
    expect(svg).toContain(`<title>0,1: KC_A</title>`);
    expect(svg).toMatch(/<g class="key layer"[^>]*><title>0,2: MO\(1\)<\/title>/);
    expect(svg).toMatch(/<g class="key trns"[^>]*><title>0,3: KC_TRNS<\/title>.*?▽/);
    expect(svg).not.toMatch(/NaN|undefined/);
  });
});
