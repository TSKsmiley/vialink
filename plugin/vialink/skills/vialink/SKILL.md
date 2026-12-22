---
name: vialink
description: This skill should be used when the user asks about or wants to change their Vial keyboard, such as "what's on layer 2", "remap caps lock to escape", "add a combo for J+K", "make a tap dance", "swap layers 1 and 2", "rename my layers", "make the left knob control volume", "my knob turns the wrong way", "back up my keymap", "load this .vil", or anything about their keymap, layers, knobs (rotary encoders), combos, tap dances, macros, key overrides, QMK settings or RGB lighting.
---

# ViaLink keyboard

Read and change the user's Vial keyboard with the `vialink` connector's tools. They are served by the ViaLink desktop app and act on the keyboard open in ViaLink: changes show up live in its window and go into its undo history. Reads are safe. Writes go straight to the keyboard's memory.

## Workflow

1. Call `list_keyboards` first. The tools act on the keyboard marked `open_in_vialink`. If none is open and several are connected, ask which one, then pass its `path` to the next call (ViaLink opens it).
2. Read before proposing a change: `get_keymap` for the whole board, or `get_layer` for one layer drawn as a picture. Refer to keys by what the user sees (layer and position or legend), not by matrix coordinates.
3. Write only when the user asked for the change. Say what will change, then do it:
   - One key: `set_key`. Several keys: one `set_keys` call. It writes all or nothing and is a single undo step.
   - Encoders (knobs, dials): `set_encoders` sets what turning one sends, per layer, counter-clockwise and clockwise. `get_keyboard_info` says which index is on which side of the board. If a knob turns the wrong way, swap its two directions. If it does nothing on a layer, look for `KC_NO` there (`KC_TRNS` falls through to the layer below). Pressing a knob is a normal key: use `set_key` on its `likely_press_key`, and check with the user that it is the right key.
   - Layers: `copy_layer`, `swap_layers`, `clear_layer`, `set_layer_name` (layer names need the Theis194 layer-names firmware).
   - `set_tap_dance`, `set_combo`, `set_macro`.
   - `load_vil` restores a .vil file. Run it with `dry_run: true` first and show the user the list of changes.
4. Before the first write to a keyboard, ViaLink saves a .vil backup and returns its path. Tell the user the path.
5. `undo_last` and `redo_last` revert or repeat the last change in ViaLink's undo history (which also holds changes the user made in the window). Offer `undo_last` when the user is unhappy with a change.
6. `export_vil` saves the current layout as a .vil file that desktop Vial can open.

## Keycodes

Use QMK expressions: `KC_A`, `KC_ESC`, `LCTL(KC_C)`, `LT(1, KC_SPC)`, `MO(2)`, `TG(3)`, `TD(0)`, `M1`, `KC_TRNS`, `KC_NO`. ViaLink refuses keycodes it can't parse before writing anything, so an error means nothing changed.

## Locked keyboards

Vial keeps macros, and some other settings, locked until the user holds the unlock keys on the keyboard. If a write fails because the keyboard is locked, tell the user which keys to hold (the error message names them). Call `unlock` only after the user agrees, and `lock` again when finished. Never try to get around the lock.

## Errors

- **The connector can't connect / "Cannot reach ViaLink"**: the ViaLink desktop app has to be running with its MCP server on (Extensions > ViaLink app > "MCP server for AI apps", off by default). Download: https://github.com/tsksmiley/vialink/releases.
- **401 / wrong token**: the user set a token in the MCP server extension's settings in ViaLink; the connector needs the same one.
- **No keyboard found / permission denied** (Linux): the user needs Vial's udev rule so ViaLink can open the keyboard (https://get.vial.today/manual/linux-udev.html), then has to unplug and replug the keyboard.
- **Another keyboard is open**: the tools only use the keyboard open in ViaLink; the user switches in ViaLink's window.
- **Keyboard disconnected**: ask the user to replug it, then call `list_keyboards` again.
