import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startTlsRelay } from "./tls-relay.ts";
import { preparePiAuthStore } from "./prepare-pi-store.ts";

const pi = process.argv[2];
if (!pi?.startsWith("/")) throw new Error("Usage: bun pi-native-probe.ts ABSOLUTE_PINNED_PI");
const provider = process.argv[3] ?? "anthropic";
if (provider !== "anthropic" && provider !== "openai-codex") throw new Error("Unsupported fixture provider");
const codex = provider === "openai-codex";
const root = await mkdtemp(join(tmpdir(), "agent-safe-pi-native-"));
let relay: Awaited<ReturnType<typeof startTlsRelay>> | undefined;
try {
  const cert = join(root, "ca.crt");
  const key = join(root, "ca.key");
  const certificate = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=agent-safe-fixture",
    "-addext", "subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com,DNS:auth.openai.com,DNS:chatgpt.com",
  ], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OPENSSL_CONF: "/dev/null" }, stdout: "ignore", stderr: "pipe" });
  assert.equal(await certificate.exited, 0, "Fixture certificate generation failed");
  const authDir = join(root, "auth-only");
  const hostAgent = join(root, "host-agent");
  const privateAgent = join(root, "private-agent");
  const home = join(root, "home");
  const project = join(root, "project");
  await Promise.all([hostAgent, privateAgent, home, project].map(path => mkdir(path, { mode: 0o700 })));
  const canonicalAuth = join(authDir, "auth.json");
  const oldAccess = "sk-ant-oat01-fixture-expired";
  const jwt = `e30.${Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })).toString("base64url")}.fixture-signature`;
  const access = codex ? jwt : "sk-ant-oat01-fixture-rotated";
  const refresh = "fixture-rotated-refresh";
  await writeFile(join(hostAgent, "auth.json"), JSON.stringify({ [provider]: {
    type: "oauth", access: codex ? jwt : oldAccess, refresh: "fixture-original-refresh", expires: 0,
    ...(codex ? { accountId: "fixture-account" } : {}),
  } }), { mode: 0o600 });
  await preparePiAuthStore({ source: join(hostAgent, "auth.json"), directory: authDir, allPiStopped: true });
  await symlink(canonicalAuth, join(privateAgent, "auth.json"));
  for (const agent of [hostAgent, privateAgent]) {
    await writeFile(join(agent, "settings.json"), JSON.stringify({
      transport: "sse", retry: { enabled: false }, quietStartup: true,
    }));
  }
  let refreshes = 0;
  let messages = 0;
  relay = await startTlsRelay({ key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8"),
    policy: {
      operations: codex ? ["codex.refresh", "codex.responses"]
        : ["anthropic.refresh", "anthropic.messages", "anthropic.betaMessages"],
      models: [codex ? "gpt-6.1-sol" : "claude-sonnet-4-20250514"], maxConcurrent: 2,
    },
    async handle(request) {
      if (request.operation === (codex ? "codex.refresh" : "anthropic.refresh")) {
        refreshes++;
        const text = new TextDecoder().decode(request.body);
        const token = codex ? new URLSearchParams(text).get("refresh_token") : JSON.parse(text).refresh_token;
        assert.equal(token, "fixture-original-refresh");
        return Response.json({ access_token: access, refresh_token: refresh, expires_in: 3600 });
      }
      assert.ok(codex ? request.operation === "codex.responses"
        : ["anthropic.messages", "anthropic.betaMessages"].includes(request.operation));
      assert.equal(request.headers.authorization, `Bearer ${access}`);
      if (!codex) {
        assert.equal(request.headers["x-app"], "cli");
        assert.ok(request.headers["user-agent"].startsWith("claude-cli/"));
      }
      messages++;
      const body = JSON.parse(new TextDecoder().decode(request.body));
      assert.ok(Array.isArray(codex ? body.input : body.messages));
      const codexOutput = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "fixture-auth-ok", annotations: [] }] };
      const codexResponse = { id: "resp_fixture", object: "response", status: "completed",
        output: [codexOutput], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      const events = codex ? [
        ["response.created", { type: "response.created", response: { ...codexResponse, status: "in_progress", output: [] } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...codexOutput, status: "in_progress", content: [] } }],
        ["response.content_part.added", { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: "msg_fixture", part: { type: "output_text", text: "", annotations: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_fixture", delta: "fixture-auth-ok" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: codexOutput }],
        ["response.completed", { type: "response.completed", response: codexResponse }],
      ] : [
        ["message_start", { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture-auth-ok" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"), XDG_CACHE_HOME: join(home, ".cache"),
    HTTPS_PROXY: `http://127.0.0.1:${relay.port}`, HTTP_PROXY: `http://127.0.0.1:${relay.port}`,
    ALL_PROXY: `http://127.0.0.1:${relay.port}`, NO_PROXY: "", NODE_EXTRA_CA_CERTS: cert,
    PI_OFFLINE: "1", TERM: "dumb",
  };
  for (const agent of [privateAgent, hostAgent]) {
    const nativeArgv = [
      resolve(pi), "--agent-dir", agent, "--offline", "--no-extensions", "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
      "--provider", provider, "--model", codex ? "gpt-6.1-sol" : "claude-sonnet-4-20250514",
      "--no-session", "-p", "fixture",
    ];
    const child: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(nativeArgv, {
      cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    // Output is deliberately not echoed: native client errors may include credentials.
    const category = /not found|unknown model|no models/i.test(stderr) ? "model unavailable"
      : /certificate|TLS/i.test(stderr) ? "TLS failure" : /account/i.test(stderr) ? "account failure" : "other";
    if (status !== 0 && category === "model unavailable") {
      const listing = Bun.spawn([pi, "--agent-dir", agent, "--offline", "--list-models", provider], {
        cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "ignore",
      });
      const listed = await new Response(listing.stdout).text();
      await listing.exited;
      const names = [...new Set(listed.match(/gpt-[a-z0-9.-]+/g) ?? [])];
      throw new Error(`Fixture model unavailable; catalog metadata: ${names.join(",")}`);
    }
    const namespaceFailure = stderr.split("\n").find(line => line.startsWith("bwrap:"));
    if (namespaceFailure) throw new Error(namespaceFailure);
    const hints = [ "Operation not permitted", "No such file", "Permission denied", "ENOENT",
      "uv_os_get_passwd", "error while loading", "Creating new namespace failed"].filter(word => stderr.includes(word));
    assert.equal(status, 0,
      `Pi fixture exit ${status}; category ${category}; refreshes ${refreshes}; messages ${messages}; hints ${hints.join(",")}`);
    assert.ok(stdout.includes("fixture-auth-ok"), "Mock streamed completion not observed");
  }
  const stored = JSON.parse(await readFile(canonicalAuth, "utf8"));
  assert.equal(stored[provider].access, access);
  assert.equal(stored[provider].refresh, refresh);
  assert.equal(refreshes, 1);
  assert.equal(messages, 2);
  console.log(`PASS: native Pi ${provider} fixture OAuth refresh, TLS termination, streaming, persisted rotation reused across private/host views`);
} finally {
  await relay?.close();
  await rm(root, { recursive: true, force: true });
}
