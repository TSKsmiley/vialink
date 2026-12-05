// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from "vitest";
import { checkRequest, hostAllowed, originAllowed, replyFor, sameSecret } from "./http.ts";
import { Dispatcher, ToolError, type Tool } from "./protocol.ts";

const echo: Tool = {
  name: "echo",
  description: "Echoes its text, or fails with a ToolError on 'fail'.",
  inputSchema: { type: "object" },
  run: async (args) => {
    if (args.text === "fail") throw new ToolError("failed on purpose");
    return { text: args.text };
  },
};

describe("Dispatcher", () => {
  const dispatcher = new Dispatcher([echo], { name: "test", version: "1" });
  const ask = async (msg: unknown) => {
    const text = await dispatcher.handle(typeof msg === "string" ? msg : JSON.stringify(msg));
    return text === null ? null : JSON.parse(text);
  };

  it("echoes the client's protocol version on initialize", async () => {
    const res = await ask({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(res.result.protocolVersion).toBe("2025-03-26");
    expect(res.result.capabilities.tools).toEqual({});
  });

  it("needs no answer for notifications and responses", async () => {
    expect(await ask({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await ask({ jsonrpc: "2.0", id: 5, result: {} })).toBeNull();
  });

  it("runs tools, and turns a ToolError into an isError result", async () => {
    const ok = await ask({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "hi" } },
    });
    expect(JSON.parse(ok.result.content[0].text)).toEqual({ text: "hi" });
    const bad = await ask({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "echo", arguments: { text: "fail" } },
    });
    expect(bad.result).toEqual({ content: [{ type: "text", text: "failed on purpose" }], isError: true });
  });

  it("answers bad input with JSON-RPC errors", async () => {
    expect((await ask("{nope")).error.code).toBe(-32700);
    expect((await ask([{ jsonrpc: "2.0", id: 1, method: "ping" }])).error.code).toBe(-32600);
    expect((await ask({ jsonrpc: "2.0", id: 4, method: "nope" })).error.code).toBe(-32601);
    expect(
      (await ask({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "x" } })).error.code,
    ).toBe(-32602);
  });
});

describe("HTTP rules", () => {
  const config = { port: 8425, token: "" };
  const head = (headers: Record<string, string>, method = "POST", target = "/mcp") => ({
    method,
    target,
    headers: { host: "127.0.0.1:8425", ...headers },
  });

  it("accepts loopback hosts on the server's port only", () => {
    expect(hostAllowed("127.0.0.1:8425", 8425)).toBe(true);
    expect(hostAllowed("localhost:8425", 8425)).toBe(true);
    expect(hostAllowed("[::1]:8425", 8425)).toBe(true);
    expect(hostAllowed("evil.example:8425", 8425)).toBe(false);
    expect(hostAllowed("127.0.0.1:9999", 8425)).toBe(false);
    expect(hostAllowed(undefined, 8425)).toBe(false);
  });

  it("accepts no Origin, or the server's own", () => {
    expect(originAllowed(undefined, 8425)).toBe(true);
    expect(originAllowed("http://localhost:8425", 8425)).toBe(true);
    expect(originAllowed("https://example.com", 8425)).toBe(false);
    expect(originAllowed("null", 8425)).toBe(false);
  });

  it("refuses what is not a POST to /mcp", () => {
    expect(checkRequest(head({}), config)).toBeNull();
    expect(checkRequest(head({}, "POST", "/mcp/?x=1"), config)).toBeNull();
    expect(checkRequest(head({}, "POST", "/"), config)?.status).toBe(404);
    expect(checkRequest(head({}, "GET"), config)?.status).toBe(405);
    expect(checkRequest(head({ "content-type": "text/plain" }), config)?.status).toBe(415);
  });

  it("needs the bearer token when one is set", () => {
    const withToken = { port: 8425, token: "abc" };
    expect(checkRequest(head({}), withToken)?.status).toBe(401);
    expect(checkRequest(head({ authorization: "Bearer abd" }), withToken)?.status).toBe(401);
    expect(checkRequest(head({ authorization: "bearer abc" }), withToken)).toBeNull();
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abcd")).toBe(false);
    expect(sameSecret("", "a")).toBe(false);
  });

  it("answers notifications with 202 and no body", () => {
    expect(replyFor(null)).toEqual({ status: 202, headers: {}, body: "" });
    expect(replyFor("{}").status).toBe(200);
  });
});
