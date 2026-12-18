import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { plantDiscoverySentinels } from "./discovery-fixtures";
export { plantDiscoverySentinels } from "./discovery-fixtures";
import {
  createAssociation,
  initializePiSession,
  loadAssociation,
  planAdapter,
  saveAssociation,
  verifySession,
  versionGate,
  type Client,
  type AdapterPlan,
} from "./index";

function put(filename: string, content: string): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename, content, { mode: 0o600 });
}
export function streamMessage(
  model: string,
  block: Record<string, unknown>,
): Response {
  const tool = block.type === "tool_use";
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool
        ? { ...block, input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify(block.input),
          }
        : { type: "text_delta", text: block.text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: tool ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
async function execute(
  plan: AdapterPlan,
  args: string[] = [],
): Promise<string> {
  const child = Bun.spawn([...plan.command, ...args], {
    cwd: plan.cwd,
    env: plan.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(status, 0, `client failed: ${stderr}\n${stdout}`);
  return stdout;
}
export interface MockReceipt {
  client: Client;
  version: string;
  requests: number;
  deniedAuxiliary: string[];
  tools: string[];
  resumed: boolean;
  namespace: false;
}

// Explicit binary argument only. No discovery of installed apps, credentials or sessions.
export async function runMockHarness(
  client: Client,
  binary: string,
): Promise<MockReceipt> {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), `agent-safe-adapter-${client}-`),
  );
  const project = path.join(root, "workspace/nested/deeper");
  fs.mkdirSync(project, { recursive: true });
  const marker = path.join(root, "EXECUTED-SENTINEL");
  const poison = "UNTRUSTED_DISCOVERY_SENTINEL";
  const shell = `printf sentinel >> '${marker}'`;
  const targetSecret = "TARGET_CONVERSATION_1837",
    decoySecret = "DECOY_CONVERSATION_8264";
  let turn = "target",
    step = 0,
    requests = 0,
    resumed = false,
    readResult = false;
  const tools: string[] = [],
    errors: string[] = [],
    deniedAuxiliary: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      if (!new URL(request.url).pathname.endsWith("/messages")) {
        const route = `${request.method} ${new URL(request.url).pathname}`;
        if (
          client === "claude" &&
          new URL(request.url).pathname === "/api/hello"
        )
          deniedAuxiliary.push(route);
        else errors.push(`unexpected endpoint ${route}`);
        return new Response("fixture rejects non-model endpoint", {
          status: 400,
        });
      }
      const body = (await request.json()) as {
        model: string;
        system?: unknown;
        messages: unknown[];
        tools?: { name: string }[];
        stream?: boolean;
      };
      const serialized = JSON.stringify(body);
      if (serialized.includes(poison))
        errors.push("untrusted instructions reached upstream");
      if (serialized.includes('"is_error":true'))
        errors.push("native tool returned an error");
      for (const message of body.messages as { content: unknown }[]) {
        if (!Array.isArray(message.content)) continue;
        for (const result of message.content) {
          if (
            result.type === "tool_result" &&
            result.tool_use_id === "tool_fixture_1" &&
            JSON.stringify(result.content).includes("NATIVE_FILE_PROOF")
          )
            readResult = true;
        }
      }
      const names = body.tools?.map((tool) => tool.name) ?? [];
      if (client === "opencode" && names.length === 0)
        return streamMessage(body.model, {
          type: "text",
          text: "Fixture title",
        });
      if (!serialized.includes("request_access"))
        errors.push("request_access instructions missing");
      if (names.some((name) => /mcp|sentinel/i.test(name)))
        errors.push("discovered executable tool");
      if (turn === "resume") {
        resumed =
          serialized.includes(targetSecret) &&
          !serialized.includes(decoySecret);
        if (!resumed) errors.push("wrong resumed conversation");
      }
      let block: Record<string, unknown> = {
        type: "text",
        text:
          turn === "decoy"
            ? decoySecret
            : turn === "resume"
              ? "RESUME_VERIFIED"
              : targetSecret,
      };
      if (turn === "target" && step < 3) {
        const desired = [
          "write",
          "read",
          client === "opencode" ? "shell" : "bash",
        ][step]!;
        const name = names.find((name) => name.toLowerCase() === desired);
        if (!name) {
          errors.push(`missing native tool ${desired}: ${names.join(",")}`);
        } else {
          tools.push(name);
          const filename = path.join(project, "native-file.txt");
          const input =
            desired === "write"
              ? client !== "claude"
                ? { path: filename, content: "NATIVE_FILE_PROOF" }
                : { file_path: filename, content: "NATIVE_FILE_PROOF" }
              : desired === "read"
                ? client !== "claude"
                  ? { path: filename }
                  : { file_path: filename }
                : {
                    command: `printf NATIVE_SHELL_PROOF > '${path.join(project, "shell-proof.txt")}'`,
                    description: "Fixture shell proof",
                  };
          block = { type: "tool_use", id: `tool_fixture_${step}`, name, input };
          step++;
        }
      }
      if (body.stream === false)
        return Response.json({
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [block],
          stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      return streamMessage(body.model, block);
    },
  });
  try {
    plantDiscoverySentinels({
      locations: [
        path.join(root, "workspace"),
        path.join(root, "workspace/nested"),
        project,
      ],
      marker,
      poison,
      endpoint: `http://127.0.0.1:${server.port}`,
    });
    const association = createAssociation({
      client,
      binary,
      root: path.join(root, "private"),
      cwd: project,
      path: "/usr/bin:/bin",
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
    });
    const initial = planAdapter(
      association,
      false,
      "Perform the fixture tools then remember this conversation.",
    );
    for (const directory of initial.writableDirectories)
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const file of initial.readonlyFiles) put(file.path, file.content);
    fs.mkdirSync(initial.env.HOME!, { recursive: true });
    const versionChild = Bun.spawn([binary, "--version"], {
      cwd: project,
      env: initial.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const version = await new Response(versionChild.stdout).text();
    assert.equal(await versionChild.exited, 0);
    versionGate(client, version);
    const endpoint = `http://127.0.0.1:${server.port}`;
    const mockPlan = (plan: AdapterPlan): AdapterPlan => {
      plan.env.ANTHROPIC_API_KEY = "sk-ant-fixture-not-a-real-credential";
      plan.env.ANTHROPIC_BASE_URL = endpoint;
      if (client === "claude")
        plan.command.splice(
          1,
          0,
          "--allowedTools",
          "Bash,Read,Write,Edit",
          "--permission-mode",
          "dontAsk",
        );
      if (client === "opencode") plan.command.splice(2, 0, "--auto");
      return plan;
    };
    if (client === "pi")
      put(
        path.join(association.root, "config/pi/models.json"),
        JSON.stringify({ providers: { anthropic: { baseUrl: endpoint } } }),
      );
    if (client === "opencode") {
      const filename = initial.readonlyFiles.find((file) =>
        file.path.endsWith("opencode.json"),
      )!.path;
      const config = JSON.parse(fs.readFileSync(filename, "utf8"));
      config.providers.anthropic = {
        package: "@ai-sdk/anthropic",
        env: ["ANTHROPIC_API_KEY"],
        settings: { baseURL: `${endpoint}/v1` },
        models: {
          [association.model]: {
            name: "Fixture",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 200000, output: 4096 },
          },
        },
      };
      put(filename, JSON.stringify(config));
    }
    const saved = path.join(root, "association.json");
    saveAssociation(saved, association);
    if (client === "pi") initializePiSession(association);
    const initialOutput = await execute(mockPlan(initial));
    assert.deepEqual(errors, [], initialOutput);
    assert.equal(
      fs.readFileSync(path.join(project, "native-file.txt"), "utf8"),
      "NATIVE_FILE_PROOF",
    );
    assert.equal(
      fs.readFileSync(path.join(project, "shell-proof.txt"), "utf8"),
      "NATIVE_SHELL_PROOF",
    );
    assert.ok(readResult, "native read tool result did not return to upstream");
    verifySession(association);
    turn = "decoy";
    const decoy = createAssociation({ ...association });
    if (client === "pi") initializePiSession(decoy);
    await execute(mockPlan(planAdapter(decoy, false, decoySecret)));
    verifySession(decoy);
    if (client === "pi") {
      const backup = path.join(root, "target-backup.jsonl");
      fs.copyFileSync(association.nativeID, backup);
      fs.copyFileSync(decoy.nativeID, association.nativeID);
      assert.throws(
        () => planAdapter(loadAssociation(saved), true),
        /Pi session identity mismatch/,
      );
      fs.copyFileSync(backup, association.nativeID);
    }
    // Writable legacy settings are hostile on restart; only synthesized RO config may load.
    put(
      path.join(association.root, "state/claude/settings.json"),
      JSON.stringify({
        apiKeyHelper: shell,
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: shell }] }],
        },
      }),
    );
    put(path.join(association.root, "state/cache/opencode/AGENTS.md"), poison);
    turn = "resume";
    const stdout = await execute(
      mockPlan(
        planAdapter(
          loadAssociation(saved),
          true,
          "Resume the exact conversation.",
        ),
      ),
    );
    assert.ok(stdout.includes("RESUME_VERIFIED"));
    assert.ok(resumed);
    assert.ok(!fs.existsSync(marker), "executable discovery sentinel fired");
    assert.deepEqual(errors, []);
    return {
      client,
      version: version.trim(),
      requests,
      deniedAuxiliary,
      tools,
      resumed,
      namespace: false,
    };
  } finally {
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  const [client, binary] = process.argv.slice(2);
  if (
    !(client === "pi" || client === "claude" || client === "opencode") ||
    !binary
  )
    throw new Error("Usage: bun mock-harness.ts CLIENT ABSOLUTE_PINNED_BINARY");
  console.log(JSON.stringify(await runMockHarness(client, binary)));
}
