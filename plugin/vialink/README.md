# ViaLink plugin for Claude

Lets Claude read and change your Vial keyboard: keymap, layers, layer names, tap dance, combos,
macros, key overrides, QMK settings, lighting, and `.vil` backups. The tools are served by the
[ViaLink desktop app](https://github.com/tsksmiley/vialink/releases) (Linux, macOS, Windows): they
act on the keyboard open in ViaLink, so Claude's changes show up live in its window and go into its
undo history, and ViaLink and Claude never fight over the keyboard.

## Setup

1. Install the ViaLink desktop app and open your keyboard in it. On Linux, add Vial's
   [udev rule](https://get.vial.today/manual/linux-udev.html) first.
2. In ViaLink, open **Extensions** and, under ViaLink app, turn on **MCP server for AI apps** (off
   by default). While it is on, closing the window keeps ViaLink running in the tray.
3. Install this plugin. Its `.mcp.json` connects to `http://127.0.0.1:8425/mcp`, ViaLink's
   default. If you changed the port or set a token, add the server by hand instead, with the
   command the extension's **Settings…** show, e.g.:

   ```sh
   claude mcp add --transport http vialink http://127.0.0.1:8425/mcp --header 'Authorization: Bearer <token>'
   ```

## Safety

- Before the first write to a keyboard, ViaLink saves a `.vil` backup (with a `.vialink` next to
  it) in its data folder under `mcp/backups/` and reports the path.
- Bad keycodes are refused before anything is written. `set_keys` writes all of its keys or none.
- `undo_last` and `redo_last` walk ViaLink's undo history; ViaLink's own Undo button works too.
- ViaLink never unlocks the keyboard on its own. Writes that need it say which keys to hold.
- The server listens on 127.0.0.1 only and refuses web pages (Host and Origin checks); a token
  keeps other programs on the computer out.

## Tools

| Read                                         | Write                                                 |
| -------------------------------------------- | ----------------------------------------------------- |
| `list_keyboards`, `get_keyboard_info`        | `set_key`, `set_keys`                                 |
| `get_keymap`, `get_layer`                    | `copy_layer`, `swap_layers`, `clear_layer`            |
| `get_tap_dances`, `get_combos`, `get_macros` | `set_layer_name`                                      |
| `get_key_overrides`, `get_qmk_settings`      | `set_tap_dance`, `set_combo`, `set_macro`             |
| `get_lighting`, `export_vil`                 | `load_vil` (with `dry_run`), `undo_last`, `redo_last` |
|                                              | `unlock`, `lock`                                      |

`get_extension_guide` reads no keyboard: it teaches the AI to make your own ViaLink extension (plugin),
a `.js` file you load in **Extensions → Load extension…**.

## AI apps that only run commands (stdio)

`bridge/vialink-mcp-bridge.mjs` is a dependency-free stdio ↔ HTTP bridge (Node.js 18+) for clients
that can only start an MCP server as a command, such as Claude desktop:

```json
{
  "mcpServers": {
    "vialink": {
      "command": "node",
      "args": ["/path/to/vialink-mcp-bridge.mjs", "--url", "http://127.0.0.1:8425/mcp"]
    }
  }
}
```

Add `"--token", "<token>"` when ViaLink has one. The desktop app also writes a copy to its data
folder and shows the exact snippet in the MCP server extension's **Settings…**.

## Trying it without a keyboard

In the ViaLink repository, `pnpm mcp:dev` serves the same tools over HTTP on the simulated KLOR from
ViaLink's test suite, without the desktop app, and `pnpm mcp:smoke` runs a scripted session
against it through the bridge.
