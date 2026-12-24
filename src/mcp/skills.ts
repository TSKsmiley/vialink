// SPDX-License-Identifier: GPL-2.0-or-later
// Skills over MCP: serves Agent Skills (a SKILL.md and its supporting files)
// to clients that support the official extension io.modelcontextprotocol/skills
// (https://modelcontextprotocol.io/extensions/skills/overview): skills/list,
// skills/get, and the files through resources/list and resources/read. Clients
// check each file's size and SHA-256 against the entry, so both are computed
// from the text served. Like protocol.ts: no dependencies, no Node, no DOM.

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

export interface SkillFile {
  /** Path in the skill's folder, e.g. "SKILL.md" or "references/api.md". */
  path: string;
  mimeType: string;
  text: string;
}

/** A skill's files, SKILL.md first. */
export interface Skill {
  files: readonly SkillFile[];
}

/** A request the client got wrong (JSON-RPC -32602). */
export class InvalidParamsError extends Error {}

/** SKILL.md's frontmatter. Only `key: plain text` lines, which is all ours use. */
export function frontmatterOf(markdown: string): Record<string, string> {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!block) throw new Error("SKILL.md has no frontmatter");
  return Object.fromEntries(
    block[1].split("\n").map((line) => {
      const m = /^([\w-]+): (\S.*)$/.exec(line);
      if (!m) throw new Error(`SKILL.md frontmatter: can't read "${line}"`);
      return [m[1], m[2]];
    }),
  );
}

const nameOf = (skill: Skill) => frontmatterOf(skill.files[0].text).name;
const uriOf = (skill: Skill, file: SkillFile) => `skill://${nameOf(skill)}/${file.path}`;

async function entryOf(skill: Skill) {
  const resources = await Promise.all(
    skill.files.map(async (file) => {
      const bytes = new TextEncoder().encode(file.text);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const hex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
      return { uri: uriOf(skill, file), digest: `sha256:${hex}`, size: bytes.length };
    }),
  );
  return { uri: resources[0].uri, frontmatter: frontmatterOf(skill.files[0].text), resources };
}

/** Skills only change with ViaLink itself, and hold nothing of the user's. */
const CACHE = { resultType: "complete", ttlMs: 300_000, cacheScope: "public" };

/** Answers the skills and resources methods; undefined for any other method. */
export async function handleSkills(
  skills: readonly Skill[],
  method: string | undefined,
  params: Record<string, unknown> = {},
): Promise<object | undefined> {
  const files = () =>
    skills.flatMap((skill) => skill.files.map((file) => ({ uri: uriOf(skill, file), file })));
  switch (method) {
    case "skills/list":
      return { skills: await Promise.all(skills.map(entryOf)), ...CACHE };
    case "skills/get": {
      const skill = skills.find((s) => uriOf(s, s.files[0]) === params.uri);
      if (!skill) throw new InvalidParamsError(`Unknown skill: ${String(params.uri)}`);
      return { skill: await entryOf(skill), ...CACHE };
    }
    case "resources/list":
      return {
        resources: files().map(({ uri, file }) => ({ uri, name: file.path, mimeType: file.mimeType })),
        ...CACHE,
      };
    case "resources/templates/list":
      return { resourceTemplates: [], ...CACHE };
    case "resources/read": {
      const found = files().find(({ uri }) => uri === params.uri);
      if (!found) throw new InvalidParamsError(`Unknown resource: ${String(params.uri)}`);
      const { uri, file } = found;
      return { contents: [{ uri, mimeType: file.mimeType, text: file.text }], ...CACHE };
    }
    default:
      return undefined;
  }
}
