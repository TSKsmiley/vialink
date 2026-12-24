# Writing a ViaLink extension

Every feature beyond the keymap (macros, tap dance, combos, lighting, layer names, layer copy and
sharing, …) is an extension. They are all written against one API: a context (`ctx`) the
extension calls, and hooks ViaLink calls. This guide walks through that API and builds a small
extension from start to finish. The design and the reasons behind it are in the plan doc's
"Extension API" tab.

Built-in extensions live in this repository and get the full API below. You can also write an
extension as a single `.js` file and load it in the Extensions dialog, without changing ViaLink. It
runs sealed off from the page and gets a smaller API: see
[Loading an extension from a file](#loading-an-extension-from-a-file).

- [The two halves](#the-two-halves)
- [Worked example: key memos](#worked-example-key-memos)
- [The core part](#the-core-part)
  - [Groups: what an extension may send](#groups-what-an-extension-may-send)
  - [probe](#probe)
  - [The context (`ctx`)](#the-context-ctx)
  - [State](#state)
  - [Background work](#background-work)
- [Manifest: dependencies, services, conflicts](#manifest-dependencies-services-conflicts)
- [Hooks](#hooks)
- [Saving to files](#saving-to-files)
- [The UI part](#the-ui-part)
- [Public API (`*.api.ts`)](#public-api-apits)
- [App-level extensions](#app-level-extensions)
- [Rules ESLint and tests enforce](#rules-eslint-and-tests-enforce)
- [Testing](#testing)
- [Checklist](#checklist)
- [Loading an extension from a file](#loading-an-extension-from-a-file)
  - [The file](#the-file)
  - [The context of a loaded extension](#the-context-of-a-loaded-extension)
  - [What the sandbox stops](#what-the-sandbox-stops)

## The two halves

| Part          | File                            | Listed in                                             | May import                                                           |
| ------------- | ------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------- |
| Core          | `src/core/extensions/<id>.ts`   | `BUILTIN_EXTENSIONS` (`src/core/extensions/index.ts`) | core code; never React or the DOM                                    |
| UI (optional) | `src/app/extensions/<id>Ui.tsx` | `APP_EXTENSIONS` (`src/app/extensions/registry.tsx`)  | its own core part, the registry and the UI kit; never the `Keyboard` |

The core part decides whether the extension runs on the connected keyboard, holds its state and
does the reads and writes. The UI part says what to draw; ViaLink draws it, each piece inside an
error boundary, and only while the core part runs on the keyboard. The two are matched by `id`.

## Worked example: key memos

A "compatible" extension (it never talks to the keyboard) that lets the user write a memo on any
key. Keys with a memo get a dot, the key inspector gets a "Memo" tab, the memos are saved in
`.vialink` files and are undoable, and clearing a layer removes its memos in the same undo step.

`src/core/extensions/key-memos.ts`:

```ts
// SPDX-License-Identifier: GPL-2.0-or-later
// Key memos: a short note on any key. A ViaLink extra (no device access).
import { layerClear } from "../layers.ts";
import { on } from "./hooks.ts";
import type { StateHandle } from "./state.ts";
import type { KeyboardExtension } from "./types.ts";

/** Memos by key, "layer,row,col" → text. */
export type Memos = Record<string, string>;

export interface KeyMemos {
  readonly memos: StateHandle<Memos>;
}

export const keyOf = (layer: number, row: number, col: number) => `${layer},${row},${col}`;

export const keyMemosExtension: KeyboardExtension<KeyMemos> = {
  id: "key-memos",
  group: "compatible",
  name: "Key memos",
  description: "Write a short memo on any key; keys with a memo get a dot.",
  async probe(ctx) {
    return { memos: ctx.state<Memos>("memos", { default: {} }) };
  },
  hooks: [
    // A cleared layer loses its memos too, in the same undo step.
    on(layerClear.after, (e, _ctx, s: KeyMemos) => {
      const kept = Object.entries(s.memos.get()).filter(([key]) => !key.startsWith(`${e.layer},`));
      s.memos.set(Object.fromEntries(kept));
    }),
  ],
};
```

`src/app/extensions/key-memosUi.tsx`:

```tsx
// SPDX-License-Identifier: GPL-2.0-or-later
import { keyMemosExtension, keyOf, type KeyMemos } from "../../core/extensions/key-memos.ts";
import { decorations, slots, type AppExtension } from "./registry.tsx";

export const keyMemosUi: AppExtension = {
  id: keyMemosExtension.id,
  decorations: decorations<KeyMemos>({
    keycap: ({ layer, row, col }, s) => {
      const memo = s.memos.get()[keyOf(layer, row, col)];
      return memo ? { dot: true, title: memo } : null;
    },
  }),
  slots: slots<KeyMemos>({
    "keyInspector.tab": {
      title: "Memo",
      Component: ({ state, layer, keys }) => {
        if (keys.length !== 1) return <p>Select one key to write a memo.</p>;
        const key = keyOf(layer, keys[0].row, keys[0].col);
        const memos = state.memos.get();
        return (
          <textarea
            aria-label="Memo"
            value={memos[key] ?? ""}
            onChange={(e) => state.memos.set({ ...memos, [key]: e.target.value })}
          />
        );
      },
    },
  }),
};
```

Then add `keyMemosExtension` to `BUILTIN_EXTENSIONS` and `keyMemosUi` to `APP_EXTENSIONS`. That is
the whole extension: it shows up in the Extensions dialog, can be turned off there, and its memos
travel with `.vialink` files under `extensions["key-memos"].state`.

The rest of this guide explains each piece.

## The core part

A `KeyboardExtension<State>` (`src/core/extensions/types.ts`) has:

| Field                                           |                                                                                                                |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `id`                                            | Stable identifier: settings, file sections, service and hook ids all key off it. Never change it once shipped. |
| `name`, `description`                           | Shown in the Extensions dialog. Say what it does for the user.                                                 |
| `group`                                         | `"standard"`, `"compatible"` or `"nonstandard"`; see below.                                                    |
| `probe(ctx)`                                    | Returns the extension's state, or `null` when the keyboard lacks the feature.                                  |
| `firmware`                                      | `{ label, url }`: where to get firmware that supports it. Required for `"nonstandard"`.                        |
| `commands`                                      | `"nonstandard"` only: the custom commands it sends.                                                            |
| `requires`, `optional`, `conflicts`, `provides` | The manifest; see [Manifest](#manifest-dependencies-services-conflicts).                                       |
| `hooks`                                         | Handlers for hook points; see [Hooks](#hooks).                                                                 |
| `vil`, `saves`, `layoutFile`                    | File support; see [Saving to files](#saving-to-files).                                                         |
| `defaultOff`                                    | `true`: off until the user switches it on in the Extensions dialog (on by default otherwise).                  |

### Groups: what an extension may send

The group is shown in the Extensions dialog and decides what the extension's `ctx.device` lets
through:

- **`"standard"`**: a feature of standard Vial firmware (macros, tap dance, combos, …). It may send
  Vial's standard commands (`src/core/protocol/standard.ts`), nothing else.
- **`"compatible"`**: a ViaLink extra that works on every Vial keyboard because it has no device
  access at all: its context has no `device`. It works through `ctx.keymap`, state and hooks.
  ESLint also stops a compatible extension from importing the protocol modules; add its files
  to the compatible block in `eslint.config.js`.
- **`"nonstandard"`**: needs firmware beyond standard Vial. It may send standard commands plus the
  `commands` it declares, and must link its `firmware`. Each `CustomCommand` has a `name` and
  `kind` (`"read"`/`"write"`) for the HID log, the request's leading `bytes` that identify it, a
  `reply` decoder, and optionally `describe(request)` for a more specific log line. Its probe must
  confirm the firmware actually answers those commands (layer names checks the status byte, since
  stock Vial leaves the reply untouched).

Anything else sent through `ctx.device` throws `ExtensionCommandError` before it reaches the
keyboard.

### probe

`probe(ctx)` runs once the keymap is loaded, after the extensions it requires or optionally uses.
Return the state the rest of the extension works with (a class instance holding `ctx` is common,
see `layerNames.ts` or `alt-repeat-key.ts`), or `null` when the keyboard doesn't support the
feature: the extension then stays inactive and the Extensions dialog says so.

Reads of many entries belong in one `ctx.device.requestMany` call, not a loop of `request`: the
desktop app sends them back to back, which is much faster.

### The context (`ctx`)

Every extension gets its own context. A `"compatible"` extension gets a `HostContext`; the other
two get a `DeviceContext`, which adds `device`.

| Member                 |                                                                                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `board`                | Read-only facts, live: protocol versions, `rows`/`cols`/`layers`, `keys`, `encoders`, layout options, macro count and memory, `capabilities`, the `keycodes` table, `codeName(code)`.                         |
| `keymap`               | `get`/`set` keys and `getEncoder`/`setEncoder`. Writes are checked, queued and recorded for undo.                                                                                                             |
| `device`               | `request(data, options)`, `requestMany(data[], options)` and `ensureUnlocked(reason)`. Everything goes through the keyboard's one `RequestQueue`. Pass `{ priority: "low" }` for background reads.            |
| `history`              | `record(write)` after every write the user can take back (undo/redo must go through the same write method, so validation, unlock checks and the queue apply); `group(label, action)` for one undo step.       |
| `state(name, options)` | State ViaLink saves, loads and re-renders; see [State](#state).                                                                                                                                               |
| `schedule`             | `every`, `once`, `idle`; see [Background work](#background-work).                                                                                                                                             |
| `use(service)`         | Another extension's service, or `null` when nothing running provides it.                                                                                                                                      |
| `notify`               | `info(message)` and `error(message)`, shown as ViaLink's own notices. Say what happened in full.                                                                                                              |
| `ui`                   | `confirm(message)` resolves true for yes; `overlay({ anchor, title, body })` points at a named element (`"keymap.layerRail"`, `"keymap.board"`, `"keymap.keyInspector"`, `"sidebar.<view id>"`) until closed. |
| `keycodes`             | `parse(name)` and `name(code)`, as promises; works the same in a file. `board.keycodes` is the whole table, for built-in extensions only.                                                                     |
| `onChange(fn)`         | Calls `fn` after the board, the keymap or extension state changed, until the extension stops. For core parts; views re-render by themselves.                                                                  |
| `onStop(fn)`           | Calls `fn` once when the extension stops or the keyboard disconnects. Tasks and overlays end by themselves.                                                                                                   |
| `changed()`            | Tells the UI that extension state changed (for state you keep yourself rather than in `ctx.state`).                                                                                                           |

### State

Plain variables in your state object need no API, but anything the user should get back after a
reload, in a file, or with undo goes in `ctx.state`:

```ts
const memos = ctx.state<Memos>("memos", {
  default: {},
  persist: "layout", // the default
  version: 2,
  // Turns a value saved by an older version into the current shape.
  upgrade: (old, fromVersion) => (fromVersion === 1 ? fromList(old as string[]) : {}),
});
memos.get();
memos.set(next); // re-renders the UI
```

- **`persist: "layout"`** (default): belongs to the layout. Saved in `.vialink` files, so it moves
  to other computers and comes back from backups, and every `set` is an undo step. If you are
  unsure, use this.
- **`persist: "browser"`**: a private room in this browser (`localStorage`). Not in files, not
  undoable, lost when site data is cleared. Good for view preferences.
- Bump `version` when the shape changes and give `upgrade`; a saved value newer than the
  extension, or unreadable, falls back to `default`.
- Names are scoped by extension id: an extension only ever sees its own state. The handle is the
  same on every call, with the options of the first.
- Setting state inside a `before` or `filter` hook handler throws; see [Hooks](#hooks).

### Background work

Never start your own timers (`setTimeout`, `setInterval`, `requestAnimationFrame`; ESLint refuses
them in extension code). Use `ctx.schedule`:

```ts
const task = ctx.schedule.every(1000, poll, { name: "battery", kind: "background" });
task.stop(); // see TaskHandle in src/core/scheduler.ts
```

Scheduled tasks don't pile up, pause while the tab is hidden or an operation is writing, stop when
the extension is turned off, and their device requests wait behind the user's own. `kind: "live"`
is for work a view shows as it happens (the matrix tester); everything else is `"background"`.

## Manifest: dependencies, services, conflicts

- **`requires: ["other-id"]`**: the other extension must run for this one to run. It probes first;
  without it this one stays off and the Extensions dialog says "Needs …". Turning it off turns
  this one off too, after asking.
- **`optional: ["other-id"]`**: used when it runs, fine without. It probes first.
- **`conflicts: ["other-id"]`**: can't run together. Turning this one on while the other runs asks
  to turn that one off. When both are on and supported, the one turned on most recently wins.
- **`provides: [...]`**: services and hook points this extension offers others. Their ids start
  with the extension's id (`"layer-sharing.paste"`).

### Services

A service is a typed object one extension offers others:

```ts
// in the owner (or its *.api.ts)
export const batteryLevel = defineService<{ percent(): number | null }>("battery.level");

// in the owner's manifest: built from its probe state
provides: [provide(batteryLevel, (state: Battery) => ({ percent: () => state.percent }))],

// in another extension, which lists "battery" in requires or optional
const battery = ctx.use(batteryLevel); // null when battery isn't running
```

ViaLink defines **core services** (ids starting `core.`) that any extension may provide and
ViaLink itself reads (`src/core/extensions/services.ts`):

- `keycodeDescriptions` (`core.keycode-descriptions`): explain keycodes your extension owns
  (`TD(0)`, `M3`) in the picker and key panel; `describe(code)` returns `null` for codes that
  aren't yours.
- `layerNames` (`core.layer-names`): supply layer names, optionally `rename` and `fromShared`
  (the name a copied layer carries).

## Hooks

A hook point is a named operation an owner (ViaLink's core or an extension) announces, and any
extension can join. Every operation runs in four phases:

1. **before**: handlers may veto with `event.preventDefault(reason)` or ask the user with
   `event.requireConfirm(message)`. Writing throws. Every before handler runs, so the user sees all
   reasons, and all questions are asked together.
2. **filter**: handlers adjust the plan and may add warnings: return the plan, or
   `{ plan, warnings }`. No writes.
3. **write**: ViaLink writes the plan.
4. **after**: handlers make their own writes, in the same undo step. If anything fails, the whole
   operation rolls back.

Undo and redo replay the recorded writes; they never run hooks again. Handlers run in load order
(dependencies first).

```ts
hooks: [
  on(layerClear.before, (e, ctx, s: MyState) => {
    if (s.isLocked(e.layer)) e.preventDefault(`layer ${e.layer} is locked`);
  }),
  on(layerSwap.after, async (e, ctx, s: MyState) => s.swap(e.a, e.b)),
],
```

`state` is the handling extension's own probe state; annotate its type in the handler.

Hook points today:

| Id                                                               | Owner         | Event                                 | Plan           |
| ---------------------------------------------------------------- | ------------- | ------------------------------------- | -------------- |
| `layer.clear` (`layerClear`, `src/core/layers.ts`)               | core          | `{ layer }`                           | the key writes |
| `layer.swap` (`layerSwap`, `src/core/layers.ts`)                 | core          | `{ a, b }`                            | `{ toA, toB }` |
| `layer-sharing.paste` (`paste`, `layer-sharing.api.ts`)          | layer-sharing | `{ source, target, mode, name, ext }` | the key writes |
| `layer-sharing.share-text` (`shareText`, `layer-sharing.api.ts`) | layer-sharing | `{ layer, put(value) }`               | none           |

Handling another extension's hook point needs that extension in `requires` or `optional`.

To offer a hook point, declare it once with `defineHook<Event, Plan>("<your-id>.<name>")` in your
`*.api.ts`, list it in `provides`, and run the operation through `Keyboard.runOperation` (see
`pasteLayer` in `layer-sharing.api.ts`). For collecting data from every handler without writes,
`Keyboard.collect` is what `shareData` uses.

## Saving to files

ViaLink saves `.vialink` files by default and can export and import Vial's `.vil`.

- **`ctx.state` with `persist: "layout"`** is saved automatically in the extension's section of
  the `.vialink` file, under `"state"`. Nothing else to do.
- **`saves: "layout-file"` plus `layoutFile`**: for data that lives on the keyboard (layer names
  are stored in firmware). `save(state)` returns your fields; `restore(state, data, fromVersion)`
  returns the writes needed to make the board match, each as `{ description, apply }`, shown in
  the load confirmation. Bump `version` when your fields' shape changes. The two fields go
  together (`manifest.test.ts` checks).
- **`vil`**: only for standard Vial features that desktop Vial also saves. `keys` lists the
  top-level `.vil` keys you own; `save` and `restore` must match vial-gui's format exactly, so files
  keep working in desktop Vial.

Loading a file with a section for an extension that is switched off offers a "Turn on …" button.
Sections for unknown or unsupported extensions are kept and written back on the next save.

## The UI part

An `AppExtension` (`src/app/extensions/registry.tsx`) matches its core part by `id` and may give:

- **`panels`**: whole editor views, shown as tabs next to Keymap. Each is
  `panel<State>({ id, title, Component, count?, modern? })`. The component gets `PanelProps`:
  `ctx`, `state` (the probe state), `ui` (the UI kit), and `onOpen(view)` / `onPlace(code, what)`
  to jump to another view or to put a keycode on the next key the user clicks. `count(state)` shows
  a number next to the title in the sidebar.
- **`layerCommands`**: entries for the layer card's ⋯ menu and right-click: `id`, `title`,
  optional `shortcut` (`"Ctrl+Shift+C"`; Ctrl means Cmd on a Mac), `section`, `danger`, `enabled`,
  `choices` for a submenu, and `run(layer, env, choice)`. A shortcut that is already taken (by
  ViaLink or an extension earlier in load order) is refused; the command stays in its menu without
  one, and the Extensions dialog names both extensions.
- **`decorations`**: `decorations<State>({ keycap, layerCard })`. `keycap` returns a dot and/or a
  title for a key's tooltip and accessible name; `layerCard` returns a line of text under a layer
  card's details.
- **`slots`**: `slots<State>({ ... })` fills named spots in ViaLink's screens:
  - `"keyInspector.tab"`: a tab in the selected key's panel; also gets `layer`, `keys` and
    `current`.
  - `"devicePanel.section"`: a section in the device panel, with a title.
  - `"topBar.item"`: an item in the top bar, before Extensions.

Views never get the `Keyboard`. The UI kit (`ui`) gives what they need of it:
`ui.KeyboardView` (the keyboard drawing, for picking keys), `ui.pickerInfo()` (for the keycode
picker) and `ui.placementsOf(code)` (where a keycode sits). Components that only need the keycode
table take `ctx.board.keycodes` directly.

An extension needs no UI part at all if it has nothing to draw: layer names shows its names through
the `layerNames` service, and `layerNamesUi.tsx` is just `{ id }`.

## Public API (`*.api.ts`)

Code outside `src/core/extensions/` and `src/app/extensions/` never imports an extension module.
Anything it may use (hook points, their event types, operations other code starts) goes in
`<id>.api.ts`, next to the extension. `layer-sharing.api.ts` is the example: the keymap view starts
pastes through `pasteLayer`, and layer names handles `paste` and `shareText`.

## App-level extensions

Some features belong to the app, not to a keyboard: the desktop app's MCP server must run with no
keyboard open, so an AI app can open one. Those are `AppLevelExtension`s (`group: "app"`), listed
in `APP_LEVEL_EXTENSIONS` and shown in the Extensions dialog under **ViaLink app**.

- **Core part** (`src/core/extensions/<id>.ts`): the manifest only: `id`, `name`, `description`,
  `group: "app"`, `platforms` (`"web"`, `"desktop"`; elsewhere the dialog shows it as unavailable,
  e.g. "Needs the ViaLink desktop app.") and optionally `defaultOff`. It is never probed and has
  no board, keymap or device access; the switch alone decides whether it runs.
- **UI part** (`src/app/extensions/<id>Ui.tsx`, listed in `APP_LEVEL_UI` in `appLevel.tsx`):
  `run(ctx)` is called while it is switched on and available, with or without a keyboard, and
  returns the function that stops it; `settings.Component` is a view the dialog opens with
  **Settings…**, whether the extension is on or off. Both get an app-level `ctx`: `platform`,
  `schedule` (tasks owned by the extension, stopped with it) and `notify`.

`src/core/extensions/mcp-server.ts` and `src/app/extensions/mcp-serverUi.tsx` are the example.
`manifest.test.ts` checks that app-level ids don't clash with keyboard extensions' and that each
runs on some platform.

## Rules ESLint and tests enforce

- `src/core/` never imports React or the DOM.
- **One way in**: outside the extension folders, code imports only the registry, the framework
  modules (`index`, `types`, `hooks`, `services`, `manifest`, `state`) or an extension's
  `*.api.ts`.
- **Views never get the Keyboard**: `*Ui.tsx` files may not import it.
- **No timers** in extension code: use `ctx.schedule`.
- **Compatible extensions have no device access**: they may not import the protocol.
- `manifest.test.ts` checks every built-in manifest: known ids, no dependency cycles, ids of
  services and hook points prefixed with the owner's id, hook dependencies declared, groups
  consistent, `saves` and `layoutFile` together.

Run `pnpm lint` and `pnpm test` before opening a pull request.

## Testing

Core parts run under Node with the simulated keyboard (`src/core/sim/`), which answers commands
like the firmware. A typical test builds a `SimulatedKeyboard` from a fixture definition, installs
the feature's simulation if it has one, loads a `Keyboard` over a `RequestQueue` and checks the
extension through `kb.extension(yourExtension)`; see `layerNames.test.ts` and `macros.test.ts`.
UI parts are tested with Testing Library under jsdom by rendering the `Editor`; see
`alt-repeat-keyUi.test.tsx`.

A new `"compatible"` extension runs on every keyboard, so tests that list the extensions running
on stock Vial (for example in `layerNames.test.ts`) need its id added.

## Checklist

- [ ] `src/core/extensions/<id>.ts` with an SPDX header, a header comment saying what it does,
      and, for ported code, its upstream vial-gui file and any deviations.
- [ ] Added to `BUILTIN_EXTENSIONS`.
- [ ] Right `group`; `firmware` and `commands` for non-standard.
- [ ] `probe` returns `null` when the keyboard lacks the feature; bulk reads use `requestMany`.
- [ ] Every user-visible write is undoable (`ctx.keymap`, `ctx.state` or `ctx.history.record`).
- [ ] Manifest: `requires`/`optional` for every service used and hook point handled.
- [ ] Files: `ctx.state`, `layoutFile` or `vil` as fits; `.vil` output matches vial-gui.
- [ ] `src/app/extensions/<id>Ui.tsx` added to `APP_EXTENSIONS`, if it has UI.
- [ ] Anything other code needs is in `<id>.api.ts`.
- [ ] Tests for the core part (and the UI part if it has one); `pnpm check`, `pnpm lint`,
      `pnpm test` pass.

## Loading an extension from a file

An extension can also be one JavaScript file that anyone loads in **Extensions → Load
extension…**. ViaLink keeps the file in this browser and runs the extension on every keyboard
you connect until you remove it. Loading the same id again replaces it, after asking. Try it with
the example, [key-notes.js](https://vialink.dev/examples/key-notes.js) (source in
`public/examples/`): a view with a note on every key, saved in `.vialink` files.

A loaded extension uses the same API as the built-in ones, but runs in a sandbox, not in ViaLink's
page: anything in the page could send any command to the keyboard over WebHID. The parts the
sandbox has so far work the same in both, and tests run the same extensions both ways to
keep it so. What a loaded extension doesn't get yet is under
[What only built-in extensions have](#what-only-built-in-extensions-have). This API is new and may
still grow and change.

### The file

The file is an ES module whose default export describes the extension:

```js
export default {
  id: "yourname.key-notes", // lowercase words joined by dots; the dot keeps it apart from built-in ids
  name: "Key notes",
  version: "1.0.0",
  description: "Write a note on any key.",

  // Optional. Runs when a keyboard connects; false or null keeps the extension off on it.
  // Without a probe it runs on every keyboard. What it returns is the `state` below.
  async probe(ctx) {
    return { notes: await ctx.state("notes", { default: {} }) };
  },

  // Optional. Marks on keycaps, and layerCard(layer, state) for layer cards.
  decorations: {
    keycap: ({ layer, row, col }, state) =>
      state.notes.get()[`${layer},${row},${col}`] ? { dot: true, title: "Has a note" } : null,
  },

  // Optional. Hook handlers: `on(layerClear.after, …)` written out, as a file has no imports.
  hooks: [{ hook: "layer.clear", phase: "after", run: (event, ctx, state) => state.notes.set({}) }],

  // Optional. Permission to send commands: see "Sending commands to the keyboard".
  // group: "standard",

  // Optional. Other extensions by id, built in or loaded.
  // requires: ["layer-sharing"], optional: [], conflicts: [],

  // Optional. Sites the view may connect to (fetch, XMLHttpRequest, WebSocket, EventSource).
  // ViaLink warns before loading a file that lists any. Leave it out to stay offline.
  // network: ["https://api.example.com"],

  // Optional. A view in the editor's sidebar.
  view: {
    title: "Key notes",
    async render(root, ctx) {
      const draw = () => (root.textContent = `Top-left key: ${ctx.board.codeName(ctx.keymap.get(0, 0, 0))}`);
      ctx.onChange(draw);
      draw();
    },
  },
};
```

- `render` gets an empty element in the view's own page. The page has plain styles for text,
  buttons, inputs and tables that follow ViaLink's light and dark mode, and the view grows with
  its content. The page lives while the view is open.
- The probe, decorations, hooks and scheduled tasks run in a hidden page of their own, which stays
  as long as the extension runs. The probe must answer within 5 seconds. That page and the view
  share data only through `ctx.state`.
- `requires`, `optional` and `conflicts` work as in
  [Manifest](#manifest-dependencies-services-conflicts).
- `decorations` get the same arguments as a built-in extension's (`keycap({ layer, row, col, code },
state)`, `layerCard(layer, state)`). ViaLink asks again after every change on the keyboard or in
  `ctx.state`; call `ctx.changed()` when they depend on something else. Titles and texts are cut at
  200 characters.
- The file can't `import` anything: bundle dependencies into it, for example with
  `esbuild --bundle --format=esm`. It may be at most 512 KB.
- Errors are shown in the view, under its content.

#### Using the internet

`network` lists whole sites, exactly as the browser writes an origin: `https://`, the host, a port
only if it isn't 443, and nothing after it (`https://api.example.com`, not
`https://api.example.com/v1` or `https://*.example.com`). At most 8.

- Only the view may connect, and only to those sites. The probe stays offline, so nothing goes out
  just because a keyboard connected.
- Before loading the file, ViaLink shows the sites and warns that anything the extension sees can go
  there: the layout, the keymap and its own data. A new version that adds a site says which.
- Requests come from an opaque origin (`Origin: null`) and carry no cookies, so the site must answer
  with `Access-Control-Allow-Origin: *`.
- The view still can't load images, fonts or pages from those sites: fetch what you need and show
  it from a `blob:` or `data:` URL.

#### Hooks in a file

Handlers work as in [Hooks](#hooks), with the hook point's id and phase written out:

| `hook`                     | `event`                               | Plan (`filter`)             | Also list in `requires` or `optional` |
| -------------------------- | ------------------------------------- | --------------------------- | ------------------------------------- |
| `layer.clear`              | `{ layer }`                           | the layer's writes          |                                       |
| `layer.swap`               | `{ a, b }`                            | `{ toA, toB }`, writes each |                                       |
| `layer-sharing.paste`      | `{ source, target, mode, name, ext }` | the target's writes         | `layer-sharing`                       |
| `layer-sharing.share-text` | `{ layer, put(value) }`               | none; only an `after` phase | `layer-sharing`                       |

- `run(event, ctx, state)` for `before` and `after`, `run(plan, event, ctx, state)` for `filter`.
- A write is `{ kind: "key", row, col, from, to }` or `{ kind: "encoder", index, direction, from, to }`,
  with keycodes as numbers. A filter that gives back anything else stops the operation.
- `await` every write in an `after` handler: one that finishes later isn't part of the undo step.
- A handler must finish within 5 seconds (time spent in `ctx.ui.confirm` doesn't count). After that
  the operation fails and the extension is stopped until it is turned off and on.

### The context of a loaded extension

The calls cross from the sandbox to ViaLink as messages. Reads answer at once from a copy ViaLink
keeps up to date; writes return promises. ViaLink checks every call (whole numbers in range, a
key that exists, plain data) and refuses the rest with an error that says why.

| Member                                                 | What it does                                                                                                                                                                                                                             |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.board`                                            | `viaProtocol`, `vialProtocol`, `uid` (a string), `rows`, `cols`, `layers`, `encoderCount`, `keys`, `encoders`, `layoutLabels`, `layoutOptions`, `macroCount`, `macroMemory`, `capabilities`, and `codeName(code)`, a keycode's QMK name. |
| `ctx.keymap.get(layer, row, col)`                      | The keycode on a key, or `undefined` where the board has no key. `getEncoder(layer, index, direction)` for encoders.                                                                                                                     |
| `await ctx.keymap.set(layer, row, col, code)`          | Writes a key, checked and undoable, like the editor's own writes. `setEncoder(layer, index, direction, code)` for encoders.                                                                                                              |
| `await ctx.keycodes.parse(name)`                       | The keycode for a QMK name or expression (`"KC_A"`, `"LT(1, KC_SPC)"`). `name(code)` is the reverse, for any keycode.                                                                                                                    |
| `await ctx.state(name, { default, persist, version })` | A state handle: `get()`, and `await set(value)`. Values are plain data (JSON), up to 256 KB each, up to 32 states. `persist` works as in [State](#state).                                                                                |
| `await ctx.history.group(label, async () => …)`        | Makes the writes inside one undo step, named with the extension's name in front ("Key notes: Fill layer 2").                                                                                                                             |
| `ctx.notify.info(text)`, `ctx.notify.error(text)`      | A notice or an error, shown with the extension's name in front.                                                                                                                                                                          |
| `await ctx.ui.confirm(question)`                       | Asks the user, with the extension's name in front; resolves true for yes.                                                                                                                                                                |
| `ctx.ui.overlay({ anchor, title, body })`              | Points at a named element until `close()` is called on what it returns; at most 4 at a time.                                                                                                                                             |
| `ctx.schedule.every(ms, fn, { name, kind })`           | A repeating task; `once(ms, fn, …)` and `idle(fn, …)` too. See [Background work](#background-work). Returns `{ stop() }`; at most 32 at a time. One started in the view ends when the view closes.                                       |
| `ctx.changed()`                                        | Has ViaLink ask for the marks again, when they depend on something other than the keyboard or `ctx.state`.                                                                                                                               |
| `ctx.onChange(fn)`                                     | Calls `fn` after the board, the keymap or the extension's state changed (an undo too). Returns a function that stops it.                                                                                                                 |

### Sending commands to the keyboard

A file that sets `group` may send commands, exactly as a built-in extension of that group (see
[Groups](#groups-what-an-extension-may-send)):

```js
export default {
  // …
  group: "nonstandard", // or "standard": Vial's standard commands only, no commands or firmware
  firmware: { label: "Theis194/vial-qmk", url: "https://github.com/Theis194/vial-qmk" },
  commands: [
    { name: "Get layer name", kind: "read", bytes: [0xfe, 0x0d, 0x09] },
    { name: "Set layer name", kind: "write", bytes: [0xfe, 0x0d, 0x0a] },
  ],

  async probe(ctx) {
    const request = (...bytes) => {
      const data = new Uint8Array(32);
      data.set(bytes);
      return ctx.device.request(data);
    };
    const first = await request(0xfe, 0x0d, 0x09, 0);
    if (first[0] !== 0) return null; // the firmware doesn't know the command
    return {
      name: async (layer) => new TextDecoder().decode((await request(0xfe, 0x0d, 0x09, layer)).slice(1, 17)),
    };
  },

  view: {
    title: "Names",
    async render(root, ctx, state) {
      root.textContent = await state.name(0);
    },
  },
};
```

- Before loading the file, ViaLink names the permission next to a red triangle and asks whether to
  allow it; so does a new version that starts to ask for it. Without `group` a file is
  `"compatible"` and has no `ctx.device`.
- `ctx.device` and `ctx.history.record({ label, undo, redo })` are there in the probe and what it
  starts (hooks, tasks, the functions of its state), not in the view. `isCurrent` isn't used.
- The view reaches the probe's state through its third argument: every member is a function that
  returns a promise (`await state.set(0, "Nav")`, `await state.count()`), also those that are plain
  values in the probe. Arguments and answers are copied, so they can't hold functions. Call
  `ctx.changed()` after a change, and the view's `ctx.onChange` hears of it.
- A probe that sends commands has 20 seconds.
- A request is a `Uint8Array` of 1 to 32 bytes; `requestMany` takes up to 1024 of them. Anything
  that is neither standard nor declared is refused before it reaches the keyboard. A file can't
  declare VIA's reset commands (`0x06`, `0x0a`, `0x0b`, `0x10`).
- Undo needs the extension: once it is turned off, undoing its writes is passed over with a notice.
- In the device panel's HID log, a loaded extension's own commands show without their names.

### What only built-in extensions have

- Services: `ctx.use` and `provides`.
- `layerCommands` and `slots`.
- `vil` and `layoutFile`: their own sections in files. `ctx.state` is saved in `.vialink` files.
- `upgrade` in `ctx.state`, which also returns a promise in a file (`await` works in both).
- `stats` on a scheduled task, and `ctx.onStop`: the sandbox is simply closed.
- The whole keycode table. In a file `ctx.board.keycodes` has `resolve(name)` and
  `serialize(code)`, and `ctx.keycodes.parse` takes expressions.
- React and ViaLink's components (`ui`): a file's view draws in a page of its own.

App-level extensions (the MCP server) are built in only: they start things on the computer itself.

`builtins.test.ts` runs the core part of every built-in keyboard extension through the sandbox and
checks that it reads, writes and undoes the same.

### What the sandbox stops

The sandbox is an `<iframe sandbox="allow-scripts">` with its own opaque origin and a
Content-Security-Policy of `default-src 'none'` (code in `src/app/extensions/loaded/`). ViaLink's
own page allows no frames from anywhere (`frame-src 'none'`). In the sandbox, an extension can't:

- reach WebHID (or, in the desktop app, the native HID bridge), so without your
  permission it can't send its own commands to the keyboard. ViaLink writes the keys it changes, so
  they show in the editor and can be undone;
- read ViaLink's page, its storage or saved layouts, or another extension's state;
- fetch, load images or fonts, or open windows or forms, except fetching from the sites in its
  `network` from its view;
- use WebRTC, which Content-Security-Policy doesn't cover: its constructors are removed before the
  file runs. Inline scripts and `on…=` attributes don't run either (nor in frames it adds), so
  attach handlers with `addEventListener`;
- navigate its frame to another site. ViaLink's page refuses the frame, and a view that leaves its
  page is stopped.

It can change keys, which you can undo, and draw anything in its own view.

What it can still do: a file written to leak can hide a little data in the name of a site it asks
the browser to get ready to connect to (`<link rel="preconnect">`). WebKitGTK, the desktop app's
browser on Linux, does make that connection. So don't count on the sandbox to keep the layout and
keymap from a hostile file. Without the permission to send commands it can't read macros, and the
keyboard itself stays out of its reach; with it, it can read and change everything Vial can.
Load files from people you trust all the same: an extension could still rearrange a keymap in ways
you notice only later.

These walls are pinned by tests (`loaded.test.tsx`: the frame's `sandbox` and `allow`, the
policy, ViaLink's `frame-src`) and were checked by hand in Chrome and WebKitGTK with a file that
tries each way out.
