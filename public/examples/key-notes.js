// SPDX-License-Identifier: GPL-2.0-or-later
// Key notes: an example ViaLink extension, loaded from a file.
// Load it in ViaLink: Extensions → Load extension…, then pick this file.
// Guide: https://vialink.dev/docs/extensions.html#loading-an-extension-from-a-file
//
// It adds a "Key notes" view: every key of a layer with what it does and a
// note you write. The notes are saved in .vialink layout files. Keys with a note
// get a dot on the keymap, and clearing a layer removes its notes in the same
// undo step. "Make empty keys transparent" shows a keymap change: one undo
// step, after asking.

export default {
  id: "example.key-notes",
  name: "Key notes",
  version: "1.1.0",
  description: "Write a note on any key. The notes are saved in .vialink layout files.",

  // What probe returns is the `state` that decorations and hooks get.
  async probe(ctx) {
    return { notes: await ctx.state("notes", { default: {} }) };
  },

  decorations: {
    keycap({ layer, row, col }, state) {
      const note = state.notes.get()[`${layer},${row},${col}`];
      return note ? { dot: true, title: note } : null;
    },
  },

  hooks: [
    {
      hook: "layer.clear",
      phase: "after",
      async run(event, ctx, state) {
        const kept = Object.entries(state.notes.get()).filter(([key]) => !key.startsWith(`${event.layer},`));
        await state.notes.set(Object.fromEntries(kept));
      },
    },
  ],

  view: {
    title: "Key notes",

    async render(root, ctx) {
      // { "layer,row,col": "note" }, saved with the layout.
      const notes = await ctx.state("notes", { default: {} });
      let layer = 0;

      const el = (tag, props = {}, ...children) => {
        const node = Object.assign(document.createElement(tag), props);
        node.append(...children);
        return node;
      };

      const draw = () => {
        const { layers, keys } = ctx.board;
        layer = Math.min(layer, layers - 1);
        const seen = new Set();
        const onLayer = keys
          .filter((k) => {
            const id = `${k.row},${k.col}`;
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
          })
          .sort((a, b) => a.row - b.row || a.col - b.col);
        const empty = onLayer.filter((k) => ctx.keymap.get(layer, k.row, k.col) === 0);

        const picker = el(
          "select",
          { onchange: (e) => ((layer = Number(e.target.value)), draw()) },
          ...Array.from({ length: layers }, (_, i) =>
            el("option", { value: i, selected: i === layer }, `Layer ${i}`),
          ),
        );
        const fill = el(
          "button",
          {
            disabled: layer === 0 || empty.length === 0,
            title: layer === 0 ? "Layer 0 has nothing below it to fall through to." : "",
            onclick: async () => {
              const ok = await ctx.ui.confirm(
                `Make the ${empty.length} empty keys on layer ${layer} transparent, so they do what the layer below does?`,
              );
              if (!ok) return;
              await ctx.history.group(`Make empty keys transparent on layer ${layer}`, async () => {
                for (const k of empty) await ctx.keymap.set(layer, k.row, k.col, 1); // 1 = KC_TRNS
              });
              ctx.notify.info(`Layer ${layer}: ${empty.length} keys are transparent now.`);
            },
          },
          `Make empty keys transparent (${empty.length})`,
        );

        const rows = onLayer.map((k) => {
          const id = `${layer},${k.row},${k.col}`;
          const code = ctx.keymap.get(layer, k.row, k.col);
          const input = el("input", {
            value: notes.get()[id] ?? "",
            placeholder: "Note",
            onchange: (e) => {
              const next = { ...notes.get() };
              if (e.target.value) next[id] = e.target.value;
              else delete next[id];
              void notes.set(next);
            },
          });
          input.setAttribute("aria-label", `Note for row ${k.row}, column ${k.col}`);
          return el(
            "tr",
            {},
            el("td", {}, `${k.row}, ${k.col}`),
            el("td", {}, code === undefined ? "" : ctx.board.codeName(code)),
            el("td", {}, input),
          );
        });

        // Redrawing replaces the inputs: keep the focus where it was.
        const focused = document.activeElement?.getAttribute("aria-label");
        root.replaceChildren(
          el("p", { style: "display:flex;gap:8px;align-items:center;margin:0 0 12px" }, picker, fill),
          el(
            "table",
            {},
            el(
              "thead",
              {},
              el("tr", {}, el("th", {}, "Row, col"), el("th", {}, "Keycode"), el("th", {}, "Note")),
            ),
            el("tbody", {}, ...rows),
          ),
        );
        if (focused) root.querySelector(`[aria-label="${CSS.escape(focused)}"]`)?.focus();
      };

      ctx.onChange(draw);
      draw();
    },
  },
};
