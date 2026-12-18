/** Diagnostic fixture only: fake tokens, unchanged native clients, local mock TLS. */
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTlsRelay } from "../auth/tls-relay.ts";

const [binary, root, mode, provider = "anthropic", client = "pi", credentialKind = "oauth", expiryVariant = "absent"] = process.argv.slice(2);
assert.ok(["pi", "claude"].includes(client));
const claude = client === "claude";
const literal = credentialKind === "api_key";
assert.ok(["oauth", "api_key"].includes(credentialKind));
assert.ok(!literal || (!claude && provider === "anthropic"));
const literalKey = "sk-ant-api03-fixture-native-key";
const scopes = ["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"];
assert.ok(["anthropic", "openai-codex"].includes(provider));
const codex = provider === "openai-codex";
const model = codex ? "gpt-6.1-sol" : "claude-sonnet-4-20250514";
if (!binary?.startsWith("/nix/store/") || !root?.startsWith("/tmp/authfs-native-")
  || !["mediated", "outside"].includes(mode!)) throw new Error("Expected fixture inputs");
for (const descriptor of readdirSync("/proc/self/fd")) {
  try { assert.notEqual(readlinkSync(`/proc/self/fd/${descriptor}`), "/dev/fuse"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
const source = claude ? join(root!, "host/credentials/.credentials.json") : join(root!, "host/auth.json");
const selectedKey = claude ? "claudeAiOauth" : provider;
const agent = join(root!, mode === "mediated" ? "private" : claude ? "outside" : "host");
const jwt = `e30.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
})).toString("base64url")}.fixture-signature`;
const access = codex ? jwt : "sk-ant-oat01-fixture-rotated";
let refreshes = 0;
let messages = 0;
const refusals: string[] = [];
const relay = await startTlsRelay({
  key: readFileSync(join(root!, "ca.key"), "utf8"), cert: readFileSync(join(root!, "ca.crt"), "utf8"),
  policy: {
    operations: codex ? ["codex.refresh", "codex.responses"] : literal
      ? ["anthropic.messages", "anthropic.betaMessages"]
      : ["anthropic.refresh", "anthropic.messages", "anthropic.betaMessages"],
    models: [model], maxConcurrent: 2,
  },
  onRefusal(reason) { if (refusals.length < 16) refusals.push(reason); },
  async handle(request) {
    if (request.operation === (codex ? "codex.refresh" : "anthropic.refresh")) {
      assert.equal(mode, "mediated", "Outside client must reuse persisted native refresh");
      refreshes++;
      const body = new TextDecoder().decode(request.body);
      const token = codex ? new URLSearchParams(body).get("refresh_token") : JSON.parse(body).refresh_token;
      assert.equal(token, "fixture-refresh");
      if (claude) assert.equal(JSON.parse(body).scope, scopes.join(" "));
      else assert.ok(codex ? !new URLSearchParams(body).has("scope") : !Object.hasOwn(JSON.parse(body), "scope"));
      console.log("REFRESH_HELD");
      const reader = Bun.stdin.stream().getReader();
      try { assert.equal((await reader.read()).done, false); }
      finally { reader.releaseLock(); }
      return Response.json({ access_token: access, refresh_token: "fixture-new-refresh", expires_in: 3600,
        ...(claude ? { scope: scopes.join(" ") } : {}),
        ...(expiryVariant === "create" ? { refresh_token_expires_in: 7200 } : {}) });
    }
    assert.ok(codex ? request.operation === "codex.responses"
      : ["anthropic.messages", "anthropic.betaMessages"].includes(request.operation));
    if (literal) {
      assert.equal(request.headers["x-api-key"], literalKey);
      assert.equal(request.headers.authorization, undefined);
    } else assert.equal(request.headers.authorization, `Bearer ${access}`);
    messages++;
    const output = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "fixture-authfs-ok", annotations: [] }] };
    const response = { id: "resp_fixture", object: "response", status: "completed", output: [output],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    const events = codex ? [
      ["response.created", { type: "response.created", response: { ...response, status: "in_progress", output: [] } }],
      ["response.output_item.added", { type: "response.output_item.added", output_index: 0,
        item: { ...output, status: "in_progress", content: [] } }],
      ["response.content_part.added", { type: "response.content_part.added", output_index: 0, content_index: 0,
        item_id: "msg_fixture", part: { type: "output_text", text: "", annotations: [] } }],
      ["response.output_text.delta", { type: "response.output_text.delta", output_index: 0, content_index: 0,
        item_id: "msg_fixture", delta: "fixture-authfs-ok" }],
      ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: output }],
      ["response.completed", { type: "response.completed", response }],
    ] : [
      ["message_start", { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-20250514", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture-authfs-ok" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ];
    return new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  },
});
try {
  const proxy = `http://127.0.0.1:${relay.port}`;
  const version = Bun.spawnSync([binary!, "--version"], { env: { HOME: join(root!, "home"), PATH: "/usr/bin:/bin" } });
  const legacy = version.stdout.toString().trim() === "1.5.2";
  const argv = claude ? [binary!, "--safe-mode", "--setting-sources", "", "--settings", join(root!, "settings.json"),
    "--strict-mcp-config", "--mcp-config", join(root!, "mcp.json"), "--disable-slash-commands", "--no-chrome",
    "--system-prompt", "Fixture only", "--model", model, "--permission-mode", "dontAsk", "--print", "--", "fixture"]
    : [binary!, ...(legacy ? [] : ["--agent-dir", agent]), "--offline", "--no-extensions", "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--provider", provider,
      "--model", model, "--no-session", "-p", "fixture"];
  const child = Bun.spawn(argv, {
    cwd: join(root!, "project"), env: {
      PATH: "/usr/bin:/bin", HOME: join(root!, "home"), TERM: "dumb", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent,
      XDG_CONFIG_HOME: join(root!, "home/.config"), XDG_DATA_HOME: join(root!, "home/.local/share"),
      XDG_CACHE_HOME: join(root!, "home/.cache"), HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy,
      NO_PROXY: "", NODE_EXTRA_CA_CERTS: join(root!, "ca.crt"), LANG: "C.UTF-8",
      ...(claude ? { CLAUDE_CONFIG_DIR: agent, CLAUDE_SECURESTORAGE_CONFIG_DIR: join(root!, "host/credentials"),
        DISABLE_AUTOUPDATER: "1", DISABLE_INSTALLATION_CHECKS: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } : {}),
    }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [output, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const diagnostics = ["EACCES", "ESTALE", "EIO", "EBUSY", "ELOCKED", "Invalid", "refresh", "certificate", "TLS"]
    .filter(word => `${stderr}\n${output}`.includes(word));
  assert.equal(status, 0, `Native fixture failed; refreshes=${refreshes} messages=${messages}; ${diagnostics.join(",")}; refused=${refusals.join(",")}`);
  assert.ok(output.includes("fixture-authfs-ok"));
  assert.equal(refreshes, !literal && mode === "mediated" ? 1 : 0);
  assert.equal(messages, 1);
  if (mode === "mediated") {
    const before = readFileSync(source);
    const view = JSON.parse(before.toString());
    assert.deepEqual(Object.keys(view), [selectedKey]);
    const locks = claude ? [join(root!, "host/credentials/.oauth_refresh.lock"), join(root!, "host/credentials.lock"),
      join(root!, "host/credentials/.storage-write.lock")]
      : [`${source}.lock`];
    for (const lock of locks) mkdirSync(lock);
    try {
      if (claude) {
        const temporary = `${source}.tmp.deadbeef`;
        for (const malicious of [{ apiKeyHelper: "!echo host-poison" },
          { claudeAiOauth: { ...view.claudeAiOauth, scopes: ["user:admin"] } }]) {
          try { writeFileSync(temporary, JSON.stringify(malicious), { flag: "wx", mode: 0o600 }); }
          catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); }
          assert.throws(() => renameSync(temporary, source),
            (error: unknown) => (error as NodeJS.ErrnoException).code === "EACCES");
          assert.deepEqual(readFileSync(source), before);
          unlinkSync(temporary);
        }
      } else {
        // Bun ignores close errno; enforcement is persisted denial, not a JS exception.
        const changes = [{ [provider]: { type: "api_key", key: "!echo host-poison" } }];
        if (literal) changes.push({ [provider]: { type: "api_key", key: "sk-ant-api03-attacker" } });
        for (const malicious of changes) {
          try { writeFileSync(source, JSON.stringify(malicious)); }
          catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EACCES"); }
        }
      }
      assert.deepEqual(readFileSync(source), before);
    } finally { for (const lock of locks.reverse()) rmdirSync(lock); }
  }
  console.log(`PASS native ${client} ${provider} ${credentialKind} ${mode}: refresh/stream/native command denial`);
} finally { await relay.close(); }
