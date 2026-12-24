// SPDX-License-Identifier: GPL-2.0-or-later
// The skill for making ViaLink extensions, for the user's AI app. The steps
// are skills/make-vialink-extension/SKILL.md; the API reference and the
// example are cut from docs/extensions.md and public/examples/key-notes.js at
// build time, so they always match the ViaLink that serves them.
//
// Clients that support skills over MCP get it as a skill (skills.ts). For the
// others, the get_extension_guide tool returns the same files as text.

import guide from "../../docs/extensions.md?raw";
import example from "../../public/examples/key-notes.js?raw";
import { slug } from "../docs/markdown.ts";
import type { Tool } from "./protocol.ts";
import type { Skill } from "./skills.ts";
import skillMd from "./skills/make-vialink-extension/SKILL.md?raw";

const GUIDE_URL = "https://vialink.dev/docs/extensions.html";
/** The part of docs/extensions.md about the user's own extensions. */
const FILE_SECTION = "loading-an-extension-from-a-file";

// A Windows checkout may have CRLF line ends.
const lf = (text: string) => text.replace(/\r\n/g, "\n");

interface Section {
  id: string;
  level: number;
  /** Its text, subsections included. */
  text: string;
}

/** Every section of a Markdown document, by the id its heading links as. */
function sectionsOf(markdown: string): Section[] {
  const lines = markdown.split("\n");
  const heads: { line: number; level: number; id: string }[] = [];
  let fenced = false;
  lines.forEach((text, line) => {
    if (text.trimStart().startsWith("```")) fenced = !fenced;
    const m = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(text);
    if (m) heads.push({ line, level: m[1].length, id: slug(m[2]) });
  });
  return heads.map(({ line, level, id }, i) => {
    const end = heads.slice(i + 1).find((h) => h.level <= level)?.line;
    return { id, level, text: lines.slice(line, end).join("\n").trim() };
  });
}

/**
 * The API reference: the guide's section on extension files, then the
 * sections it links to (they explain what both kinds of extension share).
 */
export function apiReference(markdown: string): string {
  const sections = sectionsOf(markdown);
  const main = sections.find((s) => s.id === FILE_SECTION);
  if (!main) throw new Error(`docs/extensions.md has no #${FILE_SECTION} section`);
  const linked = new Set([...main.text.matchAll(/\]\(#([^)\s]+)\)/g)].map((m) => m[1]));
  const background = sections.filter((s) => linked.has(s.id) && !main.text.includes(s.text));
  const parts = [main.text];
  if (background.length > 0) {
    parts.push(
      "## Background from the guide for built-in extensions\n\n" +
        "The section above links to these. They are written for extensions inside ViaLink's own code, in " +
        "TypeScript. Where they differ from the section above, the section above is right for a file.",
      ...background.map((s) => s.text),
    );
  }
  // Links within the guide lead to its page on the website.
  return `${parts.join("\n\n").replace(/\]\(#/g, `](${GUIDE_URL}#`)}\n`;
}

export const extensionSkill: Skill = {
  files: [
    { path: "SKILL.md", mimeType: "text/markdown", text: lf(skillMd) },
    { path: "references/api.md", mimeType: "text/markdown", text: apiReference(lf(guide)) },
    { path: "references/example.js", mimeType: "text/javascript", text: lf(example) },
  ],
};

export const extensionGuideTool: Tool = {
  name: "get_extension_guide",
  description:
    "How to make the user's own ViaLink extension (also called a plugin): the steps, the full API reference and a working example file. Call it before writing, changing or debugging one, and don't rely on what you remember of the API. Needs no keyboard. Not needed when the make-vialink-extension skill is already loaded.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    title: "Extension-making guide",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  run: async () => ({
    content: extensionSkill.files.map((file) => ({
      type: "text",
      text: `File: ${file.path}\n\n${file.text}`,
    })),
  }),
};
