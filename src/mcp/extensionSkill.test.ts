// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { apiReference, extensionGuideTool, extensionSkill } from "./extensionSkill.ts";
import { Dispatcher, type ToolResult } from "./protocol.ts";

const dispatcher = new Dispatcher([], { name: "test", version: "1", skills: [extensionSkill] });
const ask = async (method: string, params: object = {}) =>
  JSON.parse((await dispatcher.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })))!);

const SKILL_URI = "skill://make-vialink-extension/SKILL.md";

describe("the extension-making skill over MCP", () => {
  it("is declared on initialize, only by a server that has skills", async () => {
    const { capabilities } = (await ask("initialize")).result;
    expect(capabilities.extensions).toEqual({ "io.modelcontextprotocol/skills": {} });
    expect(capabilities.resources).toEqual({});
    const without = new Dispatcher([], { name: "test", version: "1" });
    const answer = await without.handle('{"jsonrpc":"2.0","id":1,"method":"skills/list"}');
    expect(JSON.parse(answer!).error.code).toBe(-32601);
  });

  it("lists every file with the size and digest of what resources/read serves", async () => {
    const [entry] = (await ask("skills/list")).result.skills;
    expect(entry.uri).toBe(SKILL_URI);
    expect(entry.frontmatter.name).toBe("make-vialink-extension");
    // YAML would read these differently from frontmatterOf.
    expect(entry.frontmatter.description).not.toMatch(/: | #|^["'[{>|*&!%@`]/);
    expect(entry.resources).toHaveLength(3);
    for (const { uri, digest, size } of entry.resources) {
      const { text } = (await ask("resources/read", { uri })).result.contents[0];
      expect(size).toBe(Buffer.byteLength(text));
      expect(digest).toBe(`sha256:${createHash("sha256").update(text).digest("hex")}`);
    }
    expect((await ask("skills/get", { uri: SKILL_URI })).result.skill).toEqual(entry);
  });

  it("links only to files it has", () => {
    const paths = extensionSkill.files.map((f) => f.path);
    const links = [...extensionSkill.files[0].text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(paths).toContain(link);
  });

  it("answers an unknown skill or file with invalid params", async () => {
    expect((await ask("skills/get", { uri: "skill://nope/SKILL.md" })).error.code).toBe(-32602);
    expect((await ask("resources/read", { uri: "skill://nope/SKILL.md" })).error.code).toBe(-32602);
  });

  it("comes as text from get_extension_guide too", async () => {
    const { content } = (await extensionGuideTool.run({})) as ToolResult;
    expect(content).toHaveLength(extensionSkill.files.length);
    extensionSkill.files.forEach((file, i) => expect(content[i].text).toContain(file.text));
  });
});

describe("apiReference", () => {
  it("documents the ctx members SKILL.md and the example use", () => {
    const [skill, api, example] = extensionSkill.files.map((f) => f.text);
    const used = new Set([...`${skill}${example}`.matchAll(/\bctx\.\w+(?:\.\w+)?/g)].map((m) => m[0]));
    expect(used.size).toBeGreaterThan(5);
    for (const member of used) {
      const [, group, name] = member.split(".");
      expect(api).toContain(`ctx.${group}`);
      if (name) expect(api).toContain(name);
    }
  });

  it("takes the file section and the sections it links to, and nothing else", () => {
    const doc = [
      "# Guide",
      "## State",
      "about state",
      "### Deeper",
      "more",
      "## Hooks",
      "built-in only",
      "## Loading an extension from a file",
      "See [State](#state) and [the file](#the-file).",
      "```md",
      "## not a heading",
      "```",
      "### The file",
      "about the file",
      "## Last",
      "the end",
    ].join("\n");
    const api = apiReference(doc);
    expect(api).toMatch(/^## Loading an extension from a file/);
    expect(api).toContain("## not a heading");
    expect(api).toContain("about state\n### Deeper\nmore");
    expect(api.match(/about the file/g)).toHaveLength(1);
    expect(api).not.toMatch(/built-in only|the end/);
    expect(api).toContain("(https://vialink.dev/docs/extensions.html#state)");
  });

  it("fails when the guide loses the section", () => {
    expect(() => apiReference("# Guide\n")).toThrow(/loading-an-extension-from-a-file/);
  });
});
