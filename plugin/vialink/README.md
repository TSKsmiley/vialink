# ViaLink plugin for Claude

Lets Claude read and change your Vial keyboard: keymap, layers, layer names, tap dance, combos,
macros, key overrides, QMK settings, lighting, and `.vil` backups. It runs ViaLink's protocol code as
a local MCP server (`server/vialink-mcp.mjs`, plain JavaScript, no dependencies).

**Linux only.** The server talks to the keyboard through `/dev/hidraw*`.

## Setup

1. Node.js 18 or newer.
2. Vial's [udev rule](https://get.vial.today/manual/linux-udev.html), so your user can open the
   keyboard's hidraw node. Unplug and replug the keyboard after adding it.
3. Install the plugin, or add the server to Claude Code by hand:

   ```sh
   claude mcp add vialink -- node /path/to/vialink/plugin/vialink/server/vialink-mcp.mjs
   ```

## Safety

- Before the first write in a session, the server saves a `.vil` backup to
  `~/.local/share/vialink-mcp/backups/` (or `$XDG_DATA_HOME/vialink-mcp/backups/`) and reports the
  path.
- Bad keycodes are refused before anything is written. `set_keys` writes all of its keys or none.
- `undo_last` and `redo_last` cover every change made through the server.
- The server never unlocks the keyboard on its own. Writes that need it say which keys to hold.

## Tools

| Read                                         | Write                                                 |
| -------------------------------------------- | ----------------------------------------------------- |
| `list_keyboards`, `get_keyboard_info`        | `set_key`, `set_keys`                                 |
| `get_keymap`, `get_layer`                    | `copy_layer`, `swap_layers`, `clear_layer`            |
| `get_tap_dances`, `get_combos`, `get_macros` | `set_layer_name`                                      |
| `get_key_overrides`, `get_qmk_settings`      | `set_tap_dance`, `set_combo`, `set_macro`             |
| `get_lighting`, `export_vil`                 | `load_vil` (with `dry_run`), `undo_last`, `redo_last` |
|                                              | `unlock`, `lock`                                      |

## Trying it without a keyboard

`node server/vialink-mcp.mjs --demo-only` serves only the simulated KLOR from ViaLink's test suite
(`--demo` adds it next to real keyboards, `--demo=locked` starts it locked).

## Rebuilding

The server is bundled from `src/mcp/` in the ViaLink repository:

```sh
pnpm mcp:bundle   # writes plugin/vialink/server/vialink-mcp.mjs
pnpm mcp:smoke    # scripted MCP session against the demo keyboard
```
