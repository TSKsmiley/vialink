---
name: vialink
description: This skill should be used when the user asks about or wants to change their Vial keyboard, such as "what's on layer 2", "remap caps lock to escape", "add a combo for J+K", "make a tap dance", "swap layers 1 and 2", "rename my layers", "back up my keymap", "load this .vil", or anything about their keymap, layers, combos, tap dances, macros, key overrides, QMK settings or RGB lighting.
---

# ViaLink keyboard

Read and change the user's Vial keyboard with the `vialink` connector's tools. Reads are safe. Writes go straight to the keyboard's memory.

## Workflow

1. Call `list_keyboards` first. If several keyboards are connected, ask which one, then pass its `path` to later calls.
2. Read before proposing a change: `get_keymap` for the whole board, or `get_layer` for one layer drawn as a picture. Refer to keys by what the user sees (layer and position or legend), not by matrix coordinates.
3. Write only when the user asked for the change. Say what will change, then do it:
   - One key: `set_key`. Several keys: one `set_keys` call. It writes all or nothing and is a single undo step.
   - Layers: `copy_layer`, `swap_layers`, `clear_layer`, `set_layer_name` (layer names need the Theis194 layer-names firmware).
   - `set_tap_dance`, `set_combo`, `set_macro`.
   - `load_vil` restores a .vil file. Run it with `dry_run: true` first and show the user the list of changes.
4. Before the first write in a session, the server saves a .vil backup and returns its path. Tell the user the path.
5. `undo_last` and `redo_last` revert or repeat the last change made through the server. Offer `undo_last` when the user is unhappy with a change.
6. `export_vil` saves the current layout as a .vil file that desktop Vial can open.

## Keycodes

Use QMK expressions: `KC_A`, `KC_ESC`, `LCTL(KC_C)`, `LT(1, KC_SPC)`, `MO(2)`, `TG(3)`, `TD(0)`, `M1`, `KC_TRNS`, `KC_NO`. The server refuses keycodes it can't parse before writing anything, so an error means nothing changed.

## Locked keyboards

Vial keeps macros, and some other settings, locked until the user holds the unlock keys on the keyboard. If a write fails because the keyboard is locked, tell the user which keys to hold (the error message names them). Call `unlock` only after the user agrees, and `lock` again when finished. Never try to get around the lock.

## Errors

- **No keyboard found / permission denied**: the user needs Vial's udev rule so their user can open `/dev/hidraw*` (https://get.vial.today/manual/linux-udev.html), then has to unplug and replug the keyboard.
- **Keyboard disconnected**: ask the user to replug it, then call `list_keyboards` again.
- Linux only: the server reads the keyboard through `/dev/hidraw`. On macOS and Windows, point the user to the ViaLink website or desktop app instead.
