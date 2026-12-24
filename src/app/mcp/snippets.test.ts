// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from "vitest";
import { connectionSnippets, newToken } from "./snippets.ts";

const URL = "http://127.0.0.1:8425/mcp";

describe("connection snippets", () => {
  it("Claude Code: an HTTP server, with the token as a header when there is one", () => {
    const [plain] = connectionSnippets(URL, "", null);
    expect(plain.text).toBe(`claude mcp add --transport http vialink ${URL}`);
    const [withToken] = connectionSnippets(URL, "abc", null);
    expect(withToken.text).toBe(
      `claude mcp add --transport http vialink ${URL} --header 'Authorization: Bearer abc'`,
    );
  });

  it("Claude desktop runs the bridge with node", () => {
    const desktop = connectionSnippets(URL, "abc", "/data/mcp/vialink-mcp-bridge.mjs")[1];
    expect(JSON.parse(desktop.text)).toEqual({
      mcpServers: {
        vialink: {
          command: "node",
          args: ["/data/mcp/vialink-mcp-bridge.mjs", "--url", URL, "--token", "abc"],
        },
      },
    });
  });

  it("HTTP clients get the URL, and the header only with a token", () => {
    const http = (token: string) =>
      JSON.parse(connectionSnippets(URL, token, null)[2].text).mcpServers.vialink;
    expect(http("")).toEqual({ type: "http", url: URL });
    expect(http("abc").headers).toEqual({ Authorization: "Bearer abc" });
  });

  it("quotes the stdio command line for a shell", () => {
    const stdio = connectionSnippets(URL, "", "/home/me/My Data/vialink-mcp-bridge.mjs")[3];
    expect(stdio.text).toBe(`node '/home/me/My Data/vialink-mcp-bridge.mjs' --url ${URL}`);
  });
});

describe("newToken", () => {
  it("is 32 hex digits, different each time", () => {
    const a = newToken();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newToken()).not.toBe(a);
  });
});
