---
name: make-vialink-extension
description: Make, change or debug an extension (also called a plugin) for ViaLink, the Vial keyboard configurator. Use when the user wants their own ViaLink extension, plugin, add-on, tool or view, or wants an existing ViaLink extension file changed or fixed.
---

# Make a ViaLink extension

"Extension" and "plugin" mean the same thing in ViaLink. The user's own extension is one JavaScript file that they load in **Extensions → Load extension…**. It runs in a sandbox and talks to ViaLink only through the `ctx` object it is given.

The API is in [references/api.md](references/api.md) and a complete working file is in [references/example.js](references/example.js). Read both before writing code. They come from the ViaLink version the user is running, so they win over anything you remember.

## Steps

1. **Settle what it does.** Work out what the user should see and what should happen to the keyboard. Ask only when the answer changes what you build.
2. **Check that the API can do it.** Use only `ctx` members the reference lists, and never guess one. If the reference has nothing for what the user wants, say so before writing code, and offer the closest thing that works. Work the MCP tools already do (one remap, a combo, a macro) needs no extension.
3. **Look at the keyboard when it helps.** `get_keyboard_info` and `get_keymap` show the real layers, keys and keycodes. Don't build one board's sizes into the file: read them from `ctx.board`.
4. **Write one `.js` file**, starting from the example's structure. Pick an id like `yourname.what-it-does` and keep it when you change the extension: saved data belongs to the id.
5. **Check it** against the list below, and run a syntax check if you can run commands (`node --check file.mjs`).
6. **Hand it over.** Save the file if you can write files, and otherwise give the whole file to copy. Then tell the user to open **Extensions → Load extension…** in ViaLink and pick it. You can't load it for them: ViaLink shows what the file may do and asks them first.
7. **Fix and reload.** Errors show in the extension's view, under its content; ask for the exact text. Raise `version` and have the user load the file again. The same id replaces the old version.

## Checklist

- The file is an ES module with `export default { … }`, has no `import`, and is within the size limit. Libraries must be bundled into it.
- Keycodes are numbers. Turn names into numbers with `await ctx.keycodes.parse("LT(1, KC_SPC)")`, and numbers into names with `ctx.board.codeName(code)`.
- Anything to keep goes in `ctx.state`. `localStorage`, cookies and IndexedDB don't work in the sandbox.
- `alert`, `confirm`, `prompt`, pop-ups and downloads don't work either. Use `ctx.ui.confirm` and `ctx.notify`.
- Several key writes for one action go in one `ctx.history.group`, so one undo takes them all back. Ask questions before opening the group, not inside it. Groups can't be nested, and one closes on its own after 30 seconds.
- Ask before changing many keys, and say how many. Await every write, and tell the user when one fails.
- Redraw from `ctx.onChange`, since the user can edit or undo at any time. A redraw replaces inputs, so keep the focus and any half-typed text.
- `ctx.board.keys` can list the same row and column more than once (layout options). Remove duplicates by row and column before writing or counting.
- To draw the keyboard, each key has `x`, `y`, `width` and `height` in key widths (1 = one key), and `rotationAngle` in degrees around `rotationX`, `rotationY`.
- Put text on the page with `textContent` or DOM properties, not `innerHTML`: layouts and notes can come from other people's files. Attach handlers with `addEventListener`: `on…=` attributes and inline scripts don't run.
- Leave colours to the page's own styles, which follow light and dark mode. For your own CSS use `var(--vl-text)`, `var(--vl-accent)` and `currentColor`. Give inputs labels.
- Ask for no permission the extension can do without. Leave `network` out unless it can't work offline, and tell the user what is sent to each site. Where the reference offers keyboard commands (`group`), use them only for what `ctx.keymap` can't do.
- If it uses hooks, await every write in a handler, or the write isn't part of the undo step, and keep handlers short: a slow one fails the user's operation.
