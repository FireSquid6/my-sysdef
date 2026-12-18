import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTlsRelay } from "./tls-relay.ts";
import { prepareClaudeAuthStore } from "./prepare-pi-store.ts";
import { resolveNativeAuth } from "./native-auth.ts";

const binary = process.argv[2];
if (!binary?.startsWith("/")) throw new Error("Usage: bun claude-native-probe.ts ABSOLUTE_PINNED_CLAUDE");
const root = await mkdtemp(join(tmpdir(), "agent-safe-claude-native-"));
let relay: Awaited<ReturnType<typeof startTlsRelay>> | undefined;
try {
  const key = join(root, "ca.key");
  const cert = join(root, "ca.crt");
  const certificate = Bun.spawn([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=agent-safe-fixture",
    "-addext", "subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com",
  ], { env: { PATH: "/usr/bin:/bin", OPENSSL_CONF: "/dev/null" }, stdout: "ignore", stderr: "ignore" });
  assert.equal(await certificate.exited, 0);
  const authBase = join(root, "auth-only");
  const auth = join(authBase, "credentials");
  const original = join(root, "original-config");
  const home = join(root, "home");
  const project = join(root, "project");
  await Promise.all([original, home, project].map(path => mkdir(path, { mode: 0o700 })));
  const scopes = ["user:profile", "user:inference", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"];
  const access = "sk-ant-oat01-fixture-rotated";
  const source = join(original, ".credentials.json");
  await writeFile(source, JSON.stringify({ claudeAiOauth: {
    accessToken: "sk-ant-oat01-fixture-expired", refreshToken: "fixture-original-refresh",
    expiresAt: 0, scopes, subscriptionType: "max", rateLimitTier: "default_claude_max_5x",
  } }), { mode: 0o600 });
  await prepareClaudeAuthStore({ source, base: authBase, allClaudeStopped: true });
  const settings = join(root, "settings.json");
  const mcp = join(root, "mcp.json");
  await writeFile(settings, "{}");
  await writeFile(mcp, '{"mcpServers":{}}');
  let refreshes = 0;
  let messages = 0;
  relay = await startTlsRelay({ key: await readFile(key, "utf8"), cert: await readFile(cert, "utf8"),
    policy: { operations: ["anthropic.messages", "anthropic.betaMessages", "anthropic.refresh"], models: ["claude-sonnet-4-20250514"], maxConcurrent: 2 },
    async handle(request) {
      if (request.operation === "anthropic.refresh") {
        refreshes++;
        assert.equal(JSON.parse(new TextDecoder().decode(request.body)).refresh_token, "fixture-original-refresh");
        return Response.json({ access_token: access, refresh_token: "fixture-rotated-refresh", expires_in: 3600,
          scope: scopes.join(" ") });
      }
      assert.equal(request.headers.authorization, `Bearer ${access}`);
      messages++;
      const body = JSON.parse(new TextDecoder().decode(request.body));
      const message = { id: "msg_fixture", type: "message", role: "assistant", content: [], model: body.model,
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } };
      const events = [
        ["message_start", { type: "message_start", message }],
        ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
        ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture-auth-ok" } }],
        ["content_block_stop", { type: "content_block_stop", index: 0 }],
        ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
        ["message_stop", { type: "message_stop" }],
      ];
      const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    },
  });
  for (const name of ["private-config", "outside-config"]) {
    const config = join(root, name);
    await mkdir(config, { mode: 0o700 });
    const child: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn([
      binary, "--safe-mode", "--setting-sources", "", "--settings", settings,
      "--strict-mcp-config", "--mcp-config", mcp, "--disable-slash-commands", "--no-chrome",
      "--system-prompt", "Fixture only", "--model", "claude-sonnet-4-20250514",
      "--permission-mode", "dontAsk", "--print", "--", "fixture",
    ], { cwd: project, env: {
      PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TERM: "dumb",
      CLAUDE_CONFIG_DIR: config, CLAUDE_SECURESTORAGE_CONFIG_DIR: auth,
      XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
      DISABLE_AUTOUPDATER: "1", DISABLE_INSTALLATION_CHECKS: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      HTTP_PROXY: `http://127.0.0.1:${relay.port}`, HTTPS_PROXY: `http://127.0.0.1:${relay.port}`,
      ALL_PROXY: `http://127.0.0.1:${relay.port}`, NO_PROXY: "", NODE_EXTRA_CA_CERTS: cert,
    }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    // Report counters only, never native auth error contents.
    assert.equal(code, 0, `Claude fixture exit ${code}, refreshes ${refreshes}, messages ${messages}, stderr bytes ${stderr.length}`);
    assert.ok(stdout.includes("fixture-auth-ok"), "Claude mock completion not observed");
  }
  const saved = JSON.parse(await readFile(join(auth, ".credentials.json"), "utf8"));
  assert.equal(saved.claudeAiOauth.accessToken, access);
  assert.equal(saved.claudeAiOauth.refreshToken, "fixture-rotated-refresh");
  assert.equal(refreshes, 1);
  assert.ok(messages >= 2);
  const plan = await resolveNativeAuth({ client: "claude", version: "2.1.232", provider: "anthropic",
    model: "claude-sonnet-4-20250514", allowedModels: ["claude-sonnet-4-20250514"],
    authRoot: authBase, originalAuthPath: source, claudeOutsideEnvConfirmed: true });
  assert.equal(plan.authType, "oauth");
  console.log("PASS: native Claude fixture OAuth refresh + shared securestorage + TLS streamed completion");
} finally {
  await relay?.close();
  await rm(root, { recursive: true, force: true });
}
