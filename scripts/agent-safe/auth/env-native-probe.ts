import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTlsRelay } from "./tls-relay.ts";
import { anthropicKeyPlaceholder, createAnthropicEnvForwarder } from "./env-key.ts";
import type { ModelPolicy } from "./transport.ts";

const [pi, claude, outsidePi] = process.argv.slice(2);
if (!pi?.startsWith("/") || !claude?.startsWith("/")) {
  throw new Error("Usage: bun env-native-probe.ts ABSOLUTE_PI ABSOLUTE_CLAUDE [ABSOLUTE_OUTSIDE_PI]");
}
const root = await mkdtemp(join(tmpdir(), "agent-safe-env-native-"));
let relay: Awaited<ReturnType<typeof startTlsRelay>> | undefined;
try {
  const keyPath = join(root, "ca.key");
  const certPath = join(root, "ca.crt");
  const certificate = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", keyPath,
    "-out", certPath, "-subj", "/CN=agent-safe-fixture", "-addext", "subjectAltName=DNS:api.anthropic.com",
  ], { env: { PATH: "/usr/bin:/bin", OPENSSL_CONF: "/dev/null" }, stdout: "ignore", stderr: "ignore" });
  assert.equal(await certificate.exited, 0);
  // Seed only this fixture process; the production signer never generates a key or performs login.
  const hostKey = `sk-ant-api03-fixture-${randomUUID()}`;
  process.env.ANTHROPIC_API_KEY = hostKey;
  const model = "claude-sonnet-4-20250514";
  const policy: ModelPolicy = { operations: ["anthropic.messages", "anthropic.betaMessages"],
    models: [model], maxConcurrent: 2 };
  let signedRequests = 0;
  const forward = createAnthropicEnvForwarder(policy, async (url, init) => {
    assert.ok(url === "https://api.anthropic.com/v1/messages" || url === "https://api.anthropic.com/v1/messages?beta=true");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-api-key"), hostKey);
    assert.equal(headers.get("authorization"), null);
    signedRequests++;
    const message = { id: "msg_fixture", type: "message", role: "assistant", content: [], model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } };
    const events = [
      ["message_start", { type: "message_start", message }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture-env-key-ok" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  });
  relay = await startTlsRelay({ key: await readFile(keyPath, "utf8"), cert: await readFile(certPath, "utf8"), policy,
    handle(request) {
      assert.equal(request.headers["x-api-key"], anthropicKeyPlaceholder);
      assert.equal(request.headers.authorization, undefined);
      return forward(request);
    },
  });
  const project = join(root, "project");
  const home = join(root, "home");
  await Promise.all([project, home].map(path => mkdir(path, { mode: 0o700 })));
  const clients: ["pi" | "claude", string][] = [["pi", pi], ["claude", claude]];
  if (outsidePi) clients.push(["pi", outsidePi]);
  for (const [index, [client, binary]] of clients.entries()) {
    const agent = join(root, `agent-${index}`);
    await mkdir(agent, { mode: 0o700 });
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin", HOME: home, TERM: "dumb", LANG: "C.UTF-8", TMPDIR: root,
      XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
      ANTHROPIC_API_KEY: anthropicKeyPlaceholder, NODE_EXTRA_CA_CERTS: certPath,
      HTTP_PROXY: `http://127.0.0.1:${relay.port}`, HTTPS_PROXY: `http://127.0.0.1:${relay.port}`,
      ALL_PROXY: `http://127.0.0.1:${relay.port}`, NO_PROXY: "", PI_OFFLINE: "1",
      DISABLE_AUTOUPDATER: "1", DISABLE_INSTALLATION_CHECKS: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    let args: string[];
    if (client === "pi") {
      env.PI_CODING_AGENT_DIR = agent;
      await writeFile(join(agent, "auth.json"), "{}", { mode: 0o600 });
      args = ["--offline", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
        "--no-themes", "--no-context-files", "--no-approve", "--provider", "anthropic", "--model", model,
        "--no-session", "--print", "fixture"];
    } else {
      env.CLAUDE_CONFIG_DIR = agent;
      await writeFile(join(agent, "settings.json"), "{}");
      await writeFile(join(agent, "mcp.json"), '{"mcpServers":{}}');
      args = ["--safe-mode", "--setting-sources", "", "--settings", join(agent, "settings.json"),
        "--strict-mcp-config", "--mcp-config", join(agent, "mcp.json"), "--disable-slash-commands", "--no-chrome",
        "--system-prompt", "Fixture only", "--model", model, "--permission-mode", "dontAsk", "--print", "--", "fixture"];
    }
    const processChild: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn([binary, ...args], {
      cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      processChild.exited, new Response(processChild.stdout).text(), new Response(processChild.stderr).text(),
    ]);
    assert.equal(code, 0, `${client} fixture failed; stderr bytes ${stderr.length}`);
    assert.ok(stdout.includes("fixture-env-key-ok"), "Native streamed key-auth completion not observed");
    if (client === "pi") assert.deepEqual(JSON.parse(await readFile(join(agent, "auth.json"), "utf8")), {});
  }
  assert.ok(signedRequests >= clients.length);
  console.log("PASS: native Pi/Claude environment-key protocol uses guest placeholder and host-only fixed-route signer");
} finally {
  await relay?.close();
  await rm(root, { recursive: true, force: true });
}
