// SPDX-License-Identifier: GPL-2.0-or-later
// ViaLink's MCP server: lets Claude (Claude Code, the Claude desktop app)
// read and change a Vial keyboard over stdio. Built into one plain
// JavaScript file by scripts/bundle_mcp.mjs (`pnpm mcp:bundle`), which the
// Claude plugin in plugin/vialink/ runs with `node`.
//
//   node vialink-mcp.mjs [--demo | --demo=locked] [--demo-only] [--data-dir <dir>]
//
// --demo adds the simulated KLOR (path demo:klor) next to real keyboards;
// --demo-only hides real keyboards. The server only talks to keyboards when a
// tool is called, and never unlocks one on its own.

import { serveStdio, log } from "./server.ts";
import { APP_VERSION, Session, defaultDataDir } from "./session.ts";
import { makeTools } from "./tools.ts";

const INSTRUCTIONS = `Reads and changes the user's Vial keyboard (keymap, layers, tap dance, combos, macros, layer names, .vil files) through ViaLink.
- Start with list_keyboards, then get_keymap or get_layer before proposing changes.
- Only write when the user asked for the change. Batch several key changes into one set_keys call.
- Keycodes are QMK expressions (KC_A, LCTL(KC_C), LT(1, KC_SPC), MO(2), TD(0), M1).
- Before the first write the server saves a .vil backup and reports its path; tell the user.
- If a write says the keyboard is locked, tell the user which keys to hold, and only call unlock once they agree.
- undo_last reverts the last change made through this server.`;

function parseArgs(argv: string[]) {
  let demo: "unlocked" | "locked" | null = null;
  let demoOnly = false;
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--demo") demo = "unlocked";
    else if (a === "--demo=locked") demo = "locked";
    else if (a === "--demo-only") {
      demoOnly = true;
      demo ??= "unlocked";
    } else if (a === "--data-dir") dataDir = argv[++i];
    else if (a.startsWith("--data-dir=")) dataDir = a.slice("--data-dir=".length);
    else if (a === "--help" || a === "-h") {
      process.stderr.write(
        "Usage: vialink-mcp [--demo | --demo=locked] [--demo-only] [--data-dir <dir>]\n" +
          "An MCP server (stdio) for Vial keyboards. See ViaLink's README, 'Using ViaLink from Claude (MCP)'.\n",
      );
      process.exit(0);
    } else if (a === "--version") {
      process.stdout.write(`${APP_VERSION}\n`);
      process.exit(0);
    }
  }
  if (process.env.VIALINK_MCP_DEMO && !demo)
    demo = process.env.VIALINK_MCP_DEMO === "locked" ? "locked" : "unlocked";
  return { demo, demoOnly, dataDir };
}

const options = parseArgs(process.argv.slice(2));
const session = new Session(options);
log(
  `ViaLink MCP ${APP_VERSION} on stdio; data in ${options.dataDir ?? defaultDataDir()}` +
    (options.demo ? `; demo keyboard (${options.demo})` : ""),
);
const tools = makeTools(session);
serveStdio(tools, { name: "vialink", version: APP_VERSION, instructions: INSTRUCTIONS }, () => {
  void session.closeAll().finally(() => process.exit(0));
});
