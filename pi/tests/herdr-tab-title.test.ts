import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import herdrTabTitle from "../extensions/herdr-tab-title.ts";

const input = { text: "Could you fix the parser?", source: "interactive" };

test("Pi asks its own provider's cheapest priced model to keep or rename its own single-Pi tab", async () => {
  const events = new Map();
  const api = { on: (name: string, handler: unknown) => events.set(name, handler) };
  const writes: unknown[] = [];
  const requests: unknown[] = [];
  let labels: Record<string, string> = { "herdr.tab": "tb-owned" };
  const tab = { id: "tb-owned", name: "pi-parser", panes: [
    { terminal: "t42", app: "pi" }, { terminal: "t43", app: null },
  ] };
  herdrTabTitle(api as unknown as ExtensionAPI, async (program, args, options) => {
    let value;
    if (program === "hc") {
      expect(args).toEqual(["get", "t42", "--json"]);
      expect(options?.env).toEqual({ HC_SOCKET: "/test/owner.sock" });
      value = { labels };
    } else if (args[0] === "ls") {
      value = { spaces: [{ machine: null, tabs: [tab] }] };
    } else {
      writes.push([program, ...args]);
      value = { ok: true };
    }
    return { code: 0, stdout: JSON.stringify(value), stderr: "" };
  });
  let answer = "KEEP";
  let splitDuringRequest = false;
  const peer = { terminal: "t44", app: "pi" };
  const ctx = { mode: "tui", model: { id: "expensive", provider: "chosen", input: ["text"], cost: { input: 10, output: 10 } }, modelRegistry: {
    getAvailable: () => [
      { id: "expensive", provider: "chosen", input: ["text"], cost: { input: 10, output: 10 } },
      { id: "image-only", provider: "chosen", input: ["image"], cost: { input: 0.01, output: 0.01 } },
      { id: "free-local", provider: "chosen", input: ["text"], cost: { input: 0, output: 0 } },
      { id: "other-provider", provider: "elsewhere", input: ["text"], cost: { input: 0.01, output: 0.01 } },
      { id: "cheap", provider: "chosen", input: ["text"], cost: { input: 0.1, output: 0.4 } },
    ],
    complete: async (model, context, options) => {
      requests.push({ model: model.id, input: JSON.parse(context.messages[0].content), options });
      if (splitDuringRequest) tab.panes.push(peer);
      return { stopReason: "stop", content: [{ type: "text", text: answer }] };
    },
  } };
  const previous = { id: process.env.HC_TERMINAL_ID, socket: process.env.HC_TERMINAL_SOCKET };
  process.env.HC_TERMINAL_ID = "t42";
  process.env.HC_TERMINAL_SOCKET = "/test/owner.sock";
  try {
    const submit = events.get("input");
    await submit(input, ctx);
    expect(requests[0]).toMatchObject({ model: "cheap", input: { title: "pi-parser", prompt: input.text } });
    expect(writes).toEqual([]);

    answer = "RENAME fix-json-parser";
    await submit({ ...input, streamingBehavior: "steer" }, ctx);
    expect(writes).toEqual([["herdr-app", "do", "tab.rename", '{"id":"tb-owned","name":"pi-fix-json-parser"}']]);

    answer = "RENAME more-than-three-words";
    await submit(input, ctx);
    expect(writes).toHaveLength(1);

    answer = "RENAME fix-json-parser";
    splitDuringRequest = true;
    await submit(input, ctx);
    expect(writes).toHaveLength(1);
    await submit(input, ctx); // Already in n-panes mode: no model request.
    tab.panes.pop();
    await submit({ ...input, text: "/reload" }, ctx);
    await submit({ ...input, text: '<hc from="t2">Report back</hc>' }, ctx);
    await submit(input, { ...ctx, mode: "rpc" });
    labels = {};
    await submit(input, ctx);
    expect(requests).toHaveLength(4);
  } finally {
    if (previous.id === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = previous.id;
    if (previous.socket === undefined) delete process.env.HC_TERMINAL_SOCKET;
    else process.env.HC_TERMINAL_SOCKET = previous.socket;
  }
});
