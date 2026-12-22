import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startHerdrMcp } from "../scripts/herdr-mcp.ts";

test("authenticated MCP reads any terminal and only sends to idle Pi agents", async () => {
  const token = "a".repeat(64);
  const calls: string[][] = [];
  let foreground = "fish";
  let state = "done";
  const server = startHerdrMcp({
    port: 0, token,
    async hc(...args) {
      calls.push(args);
      if (args[0] === "machine") return '{"machines":[{"name":"other"}]}';
      if (args[0] === "ls") return '{"terminals":[{"address":"other/t1"}]}';
      if (args[0] === "get") return JSON.stringify({
        address: args[2],
        foreground: { name: foreground }, reported: true, status: { app: "pi", state },
      });
      if (args[0] === "read") return "terminal contents";
      return '{"sent":true}';
    },
  });
  const endpoint = new URL("/mcp", server.url);
  const headers = { Authorization: `Bearer ${token}` };
  const client = new Client({ name: "test", version: "1.0.0" });
  try {
    expect((await fetch(endpoint, { method: "POST" })).status).toBe(401);
    const browser = await fetch(endpoint, {
      method: "POST", headers: { ...headers, Origin: "https://example.com" },
    });
    expect(browser.status).toBe(403);
    expect(calls).toEqual([]);
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } }));
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      "list_machines", "list_terminals", "read_terminal", "send_message",
    ]);
    await client.callTool({ name: "list_machines" });
    await client.callTool({ name: "list_terminals" });
    expect(calls).toEqual([["machine", "ls", "--json"], ["ls", "--json"]]);

    const address = "other/t1";
    const read = { name: "read_terminal", arguments: { address, lines: 10 } };
    const send = { name: "send_message", arguments: { address, message: "--help" } };
    expect((await client.callTool(read)).content).toEqual([{ type: "text", text: "terminal contents" }]);
    expect(calls.at(-1)).toEqual(["read", "--lines", "10", address]);
    expect((await client.callTool(send)).isError).toBe(true);
    expect(calls.at(-1)).toEqual(["get", "--json", address]);
    foreground = "pi";
    expect((await client.callTool(send)).isError).toBe(true);
    expect(calls.at(-1)).toEqual(["get", "--json", address]);
    state = "idle";
    expect((await client.callTool(send)).isError).toBeUndefined();
    expect(calls.at(-1)).toEqual(["send", "--json", "--if", "idle", "--", address, "--help"]);
    const before = calls.length;
    const multiline = { ...send, arguments: { address, message: "foo\nbar" } };
    expect((await client.callTool(multiline)).isError).toBe(true);
    expect((await client.callTool({ ...read, arguments: { address: "--help" } })).isError).toBe(true);
    expect(calls).toHaveLength(before);
  } finally {
    await client.close();
    await server.stop(true);
  }
});
