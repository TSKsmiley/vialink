// SPDX-License-Identifier: GPL-2.0-or-later
// A scripted MCP session against the test server (src/mcp/devserver.ts, the
// demo keyboard, a simulated KLOR), no hardware or desktop app needed. It
// bundles the server, starts it on a free port, and talks to it the two ways
// AI apps do: through the stdio bridge (plugin/vialink/bridge/) for the tool
// checks (initialize, tools/list, reads, a write with its automatic backup,
// undo, batch writes, encoders, tap dance, combo, macro, layer name, .vil export and
// load, and the locked-board error), and over HTTP directly for the
// endpoint's rules (Host, Origin, token, 202, 405, 404).
// `pnpm mcp:smoke` runs it; exits 1 on a failure.
//
//   node scripts/mcp_smoke.mjs [--verbose]

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = join(tmpdir(), `vialink-mcp-dev-${process.pid}.mjs`);
const bridge = join(root, "plugin/vialink/bridge/vialink-mcp-bridge.mjs");
const verbose = process.argv.includes("--verbose");
let failures = 0;

execFileSync(process.execPath, [join(root, "scripts/bundle_mcp.mjs"), "--out", bundle], {
  stdio: verbose ? "inherit" : "ignore",
});

/** Starts the test server on a free port; resolves with its URL. */
function startServer(args) {
  const dataDir = mkdtempSync(join(tmpdir(), "vialink-mcp-"));
  const child = spawn(process.execPath, [bundle, "--port", "0", "--data-dir", dataDir, ...args], {
    stdio: ["ignore", "pipe", verbose ? "inherit" : "ignore"],
  });
  return new Promise((resolveStart, reject) => {
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const nl = out.indexOf("\n");
      if (nl < 0) return;
      const { url } = JSON.parse(out.slice(0, nl));
      resolveStart({
        url,
        stop: () =>
          new Promise((done) => {
            child.on("exit", () => {
              rmSync(dataDir, { recursive: true, force: true });
              done();
            });
            child.kill("SIGTERM");
          }),
      });
    });
    child.on("exit", (code) => reject(new Error(`the test server exited (${code})`)));
  });
}

/** A client session through the stdio bridge. */
async function start(args = [], { token } = {}) {
  const server = await startServer([...args, ...(token ? ["--token", token] : [])]);
  const child = spawn(process.execPath, [bridge, "--url", server.url, ...(token ? ["--token", token] : [])], {
    stdio: ["pipe", "pipe", verbose ? "inherit" : "ignore"],
  });
  let buffer = "";
  let nextId = 1;
  const waiting = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const call = async (name, args = {}) => {
    const msg = await rpc("tools/call", { name, arguments: args });
    if (msg.error) throw new Error(`${name}: ${msg.error.message}`);
    const text = msg.result.content[0].text;
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      // plain text answer
    }
    if (verbose) console.log(`\n→ ${name} ${JSON.stringify(args)}\n${text.slice(0, 1500)}`);
    return { error: msg.result.isError === true, data, text };
  };
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  const stop = () =>
    new Promise((resolve) => {
      child.on("exit", () => void server.stop().then(resolve));
      child.stdin.end();
    });
  return { rpc, call, notify, stop, url: server.url };
}

function check(what, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
}

const keyAt = (layout, layer, row, col) =>
  layout.layers[layer].keys.find((k) => k.row === row && k.col === col)?.keycode;

// ── An unlocked demo board ──
{
  const s = await start();
  const init = await s.rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "1" },
  });
  check("initialize echoes the protocol version", init.result?.protocolVersion === "2025-06-18");
  check("initialize offers tools", typeof init.result?.capabilities?.tools === "object");
  s.notify("notifications/initialized");
  check("ping", (await s.rpc("ping", {})).result !== undefined);

  const list = await s.rpc("tools/list", {});
  const names = list.result.tools.map((t) => t.name);
  check(`tools/list has ${names.length} tools`, names.includes("get_keymap") && names.includes("set_keys"));
  const ann = Object.fromEntries(list.result.tools.map((t) => [t.name, t.annotations]));
  check(
    "reads are marked read-only",
    ann.get_keymap?.readOnlyHint === true && ann.set_key?.readOnlyHint === false,
  );
  check("layer clear is marked destructive", ann.clear_layer?.destructiveHint === true);

  const kbs = (await s.call("list_keyboards")).data.keyboards;
  check(
    "list_keyboards finds the demo KLOR",
    kbs.length === 1 && kbs[0].path === "demo:klor" && kbs[0].vial_protocol === 6,
  );

  const info = (await s.call("get_keyboard_info")).data;
  check(
    "get_keyboard_info: 4 layers with names",
    info.layers.map((l) => l.name).join() === "Base,Lower,Raise,Adjust",
  );

  const keymap = (await s.call("get_keymap")).data;
  const thumb = keyAt(keymap, 0, 3, 4);
  check("get_keymap shows LT1(KC_SPACE) on the left thumb", thumb === "LT1(KC_SPACE)", thumb);
  const thumbLabel = keymap.layers[0].keys.find((k) => k.row === 3 && k.col === 4)?.label;
  check("…with a readable label", /layer 1 while held/.test(thumbLabel ?? ""), thumbLabel);

  const layer = (await s.call("get_layer", { layer: 1 })).data;
  check(
    "get_layer draws a picture",
    typeof layer.picture === "string" && layer.picture.split("\n").length > 3,
  );
  if (verbose) console.log(layer.picture);

  const bad = await s.call("set_key", { layer: 0, row: 0, col: 1, keycode: "KC_NOPE" });
  check(
    "an invalid keycode is refused before anything is written",
    bad.error && /not a valid keycode/.test(bad.text),
  );

  const set = await s.call("set_key", { layer: 0, row: 0, col: 1, keycode: "LCTL(KC_A)" });
  check(
    "set_key returns before and after",
    set.data.before?.keycode === "KC_Q" && set.data.after?.keycode === "LCTL(KC_A)",
  );
  const backupPath = /: (.+\.vil)$/.exec(set.data.backup ?? "")?.[1];
  check("the first write saves a .vil backup", !!backupPath && existsSync(backupPath), set.data.backup);
  const set2 = await s.call("set_key", { layer: 0, index: 0, keycode: "KC_ESC" });
  check("only the first write makes a backup", !set2.error && set2.data.backup === undefined);

  const undo = await s.call("undo_last");
  const undo2 = await s.call("undo_last");
  const afterUndo = (await s.call("get_keymap")).data;
  check(
    "undo_last restores both keys",
    !undo.error && !undo2.error && keyAt(afterUndo, 0, 0, 1) === "KC_Q",
    keyAt(afterUndo, 0, 0, 1),
  );
  const redo = await s.call("redo_last");
  check("redo_last", !redo.error && /KC_Q/.test(redo.data.redone ?? ""), redo.text);
  await s.call("undo_last");

  const batch = await s.call("set_keys", {
    label: "Arrows on Lower",
    changes: [
      { layer: 1, row: 5, col: 5, keycode: "KC_LEFT" },
      { layer: 1, row: 5, col: 4, keycode: "KC_DOWN" },
      { layer: 1, row: 5, col: 3, keycode: "KC_UP" },
      { layer: 1, row: 5, col: 2, keycode: "KC_RIGHT" },
    ],
  });
  check("set_keys writes a batch", !batch.error && batch.data.changed?.length === 4, batch.text);
  const badBatch = await s.call("set_keys", {
    changes: [
      { layer: 1, row: 5, col: 5, keycode: "KC_A" },
      { layer: 1, row: 5, col: 4, keycode: "NOT_A_KEY" },
    ],
  });
  const afterBad = (await s.call("get_keymap")).data;
  check(
    "set_keys writes nothing when one keycode is bad",
    badBatch.error && keyAt(afterBad, 1, 5, 5) === "KC_LEFT",
  );
  const undoBatch = await s.call("undo_last");
  check("the batch is one undo step", /Arrows on Lower/.test(undoBatch.data.undone ?? ""), undoBatch.text);

  // Encoders: the demo KLOR has volume on the left knob (0) and tracks on the right (1).
  const knobs = info.encoders;
  check(
    "get_keyboard_info says where the knobs are",
    knobs.length === 2 && knobs[0].side === "left" && knobs[1].side === "right",
    JSON.stringify(knobs),
  );
  check(
    "…and which key is likely their push button",
    knobs[0].likely_press_key?.row === 3 &&
      knobs[0].likely_press_key?.col === 5 &&
      knobs[1].likely_press_key?.row === 7 &&
      knobs[1].likely_press_key?.col === 5,
    JSON.stringify(knobs),
  );
  const encoderAt = async (layer, index) => {
    const e = (await s.call("get_layer", { layer })).data.encoders[index];
    return `${e.counter_clockwise.keycode} ${e.clockwise.keycode}`;
  };
  const reversed = await s.call("set_encoders", {
    changes: [{ layer: 0, encoder: 0, counter_clockwise: "KC_VOLU", clockwise: "KC_VOLD" }],
  });
  check("set_encoders reverses a knob", (await encoderAt(0, 0)) === "KC_VOLU KC_VOLD", reversed.text);
  const oneWay = await s.call("set_encoders", {
    label: "Scroll knobs",
    changes: [
      { layer: 0, encoder: 1, clockwise: "KC_WH_D" },
      { layer: 1, encoder: 0, counter_clockwise: "KC_LEFT", clockwise: "KC_RIGHT" },
    ],
  });
  check(
    "set_encoders keeps a direction left out, and writes several layers",
    (await encoderAt(0, 1)) === "KC_MPRV KC_WH_D" && (await encoderAt(1, 0)) === "KC_LEFT KC_RIGHT",
    oneWay.text,
  );
  const badKnob = await s.call("set_encoders", {
    changes: [
      { layer: 0, encoder: 0, clockwise: "KC_A" },
      { layer: 0, encoder: 1, clockwise: "NOT_A_KEY" },
    ],
  });
  check(
    "set_encoders writes nothing when one keycode is bad",
    badKnob.error && (await encoderAt(0, 0)) === "KC_VOLU KC_VOLD",
    badKnob.text,
  );
  const noKnob = await s.call("set_encoders", { changes: [{ layer: 0, encoder: 2, clockwise: "KC_A" }] });
  check("an encoder that isn't there is refused", noKnob.error && /does not exist/.test(noKnob.text));
  const noTurn = await s.call("set_encoders", { changes: [{ layer: 0, encoder: 0 }] });
  check("a change without a direction is refused", noTurn.error, noTurn.text);
  const undoKnobs = await s.call("undo_last");
  await s.call("undo_last");
  check(
    "each set_encoders call is one undo step",
    /Scroll knobs/.test(undoKnobs.data.undone ?? "") &&
      (await encoderAt(0, 0)) === "KC_VOLD KC_VOLU" &&
      (await encoderAt(0, 1)) === "KC_MPRV KC_MNXT",
    undoKnobs.text,
  );

  const td = await s.call("set_tap_dance", {
    index: 1,
    on_tap: "KC_A",
    on_hold: "KC_LCTL",
    tapping_term_ms: 180,
  });
  check("set_tap_dance", !td.error && /tap KC_A, hold KC_LCTRL/.test(td.data.after ?? ""), td.text);
  const tds = (await s.call("get_tap_dances")).data;
  check("get_tap_dances shows it", tds.tap_dances[1].tapping_term_ms === 180);

  const combo = await s.call("set_combo", { index: 1, keys: ["KC_D", "KC_F"], output: "KC_TAB" });
  check("set_combo", !combo.error, combo.text);
  const combos = (await s.call("get_combos")).data;
  check("get_combos shows it", combos.combos[1].output === "KC_TAB" && combos.combos[1].keys[1] === "KC_F");

  const macro = await s.call("set_macro", {
    index: 2,
    actions: [
      { type: "text", text: "git status" },
      { type: "tap", keys: ["KC_ENT"] },
    ],
  });
  check("set_macro", !macro.error && macro.data.after?.length === 2, macro.text);
  const macros = (await s.call("get_macros")).data;
  check(
    "get_macros shows it and the starter macro",
    macros.macros[2].actions[0].text === "git status" && /Hello/.test(macros.macros[0].actions[0].text),
  );

  const rename = await s.call("set_layer_name", { layer: 3, name: "Lights" });
  check("set_layer_name", !rename.error && rename.data.after === "Lights", rename.text);

  check("get_key_overrides", !(await s.call("get_key_overrides")).error);
  check("get_qmk_settings", !(await s.call("get_qmk_settings")).error);
  const light = await s.call("get_lighting");
  check("get_lighting (VialRGB)", !light.error && light.data.kinds?.includes("vialrgb"), light.text);

  const swap = await s.call("swap_layers", { a: 1, b: 2 });
  check("swap_layers", !swap.error, swap.text);
  const copy = await s.call("copy_layer", { from: 0, to: 3 });
  check("copy_layer", !copy.error && copy.data.keys_written > 0, copy.text);
  const cleared = await s.call("clear_layer", { layer: 3 });
  check("clear_layer", !cleared.error, cleared.text);

  const exp = await s.call("export_vil");
  check("export_vil saves a .vil", !exp.error && existsSync(exp.data.saved.vil), exp.text);

  // Load the backup from the start: everything back as it was.
  const dry = await s.call("load_vil", { path: backupPath, dry_run: true });
  check("load_vil dry_run lists changes", !dry.error && dry.data.changes > 0, dry.text);
  const load = await s.call("load_vil", { path: backupPath });
  check("load_vil restores the backup", !load.error && /Wrote/.test(load.data.result ?? ""), load.text);
  const restored = (await s.call("get_keymap")).data;
  check(
    "…keymap as at the start",
    JSON.stringify(restored.layers.map((l) => l.keys)) === JSON.stringify(keymap.layers.map((l) => l.keys)),
  );
  const again = await s.call("load_vil", { path: backupPath, dry_run: true });
  check("…nothing left to change", again.data.changes === 0, again.text);

  await s.stop();
}

// ── A locked demo board ──
{
  const s = await start(["--locked"]);
  await s.rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "smoke" },
  });
  const kbs = (await s.call("list_keyboards")).data.keyboards;
  check("a locked board shows as locked", kbs[0].locked === true);
  const key = await s.call("set_key", { layer: 0, row: 0, col: 1, keycode: "KC_A" });
  check("normal key writes need no unlock", !key.error, key.text);
  const macro = await s.call("set_macro", { index: 1, actions: [{ type: "text", text: "hi" }] });
  check(
    "a macro write on a locked board says how to unlock",
    macro.error && /locked/.test(macro.text) && /row 0, col 3/.test(macro.text),
    macro.text,
  );
  const unlock = await s.call("unlock", { timeout_seconds: 10 });
  check("unlock (the demo holds its own keys)", !unlock.error, unlock.text);
  const macro2 = await s.call("set_macro", { index: 1, actions: [{ type: "text", text: "hi" }] });
  check("the macro writes once unlocked", !macro2.error, macro2.text);
  const lock = await s.call("lock");
  check("lock", /Locked/.test(lock.text), lock.text);
  await s.stop();
}

// ── The HTTP endpoint's rules ──
{
  const server = await startServer(["--token", "s3cret"]);
  const { port } = new URL(server.url);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const post = (headers = {}, payload = body, url = server.url) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer s3cret", ...headers },
      body: payload,
    });
  const ok = await post();
  check("POST with the token: 200 JSON", ok.status === 200 && (await ok.json()).result !== undefined);
  check("no token: 401", (await post({ authorization: "" })).status === 401);
  check("wrong token: 401", (await post({ authorization: "Bearer nope" })).status === 401);
  check("a web page's Origin: 403", (await post({ origin: "https://example.com" })).status === 403);
  check(
    "the server's own Origin is fine",
    (await post({ origin: `http://127.0.0.1:${port}` })).status === 200,
  );
  // fetch won't send a forged Host; node:http can.
  const { request } = await import("node:http");
  const forged = await new Promise((done) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          host: `evil.example:${port}`,
          authorization: "Bearer s3cret",
          "content-type": "application/json",
        },
      },
      (res) => {
        res.resume();
        done(res.statusCode);
      },
    );
    req.end(body);
  });
  check("a rebinding Host (evil.example): 403", forged === 403, forged);
  const note = await post({}, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  check("a notification: 202, no body", note.status === 202 && (await note.text()) === "");
  const get = await fetch(server.url, { headers: { authorization: "Bearer s3cret" } });
  check("GET (no SSE stream): 405", get.status === 405 && get.headers.get("allow") === "POST");
  check("another path: 404", (await post({}, body, server.url.replace("/mcp", "/other"))).status === 404);
  const parse = await post({}, "{not json");
  check("bad JSON: a JSON-RPC parse error", (await parse.json()).error?.code === -32700);
  await server.stop();
}

// ── The bridge with a token, and with ViaLink not running ──
{
  const s = await start([], { token: "t0ken" });
  const init = await s.rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke" },
  });
  check("the bridge passes the token", init.result?.serverInfo?.name === "vialink", JSON.stringify(init));
  await s.stop();
  const dead = spawn(process.execPath, [bridge, "--url", "http://127.0.0.1:9/mcp"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const answer = await new Promise((done) => {
    dead.stdout.setEncoding("utf8");
    dead.stdout.once("data", (line) => done(JSON.parse(line)));
    dead.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");
  });
  check(
    "with ViaLink not running, the bridge says how to start it",
    answer.id === 7 && /Start the ViaLink desktop app/.test(answer.error?.message ?? ""),
    JSON.stringify(answer),
  );
}

rmSync(bundle, { force: true });
console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
