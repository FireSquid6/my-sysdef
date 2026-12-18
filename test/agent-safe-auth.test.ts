import { describe, expect, spyOn, test } from "bun:test";
import { Duplex, PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, lstat, realpath, rm, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { preparePiAuthStore, prepareClaudeAuthStore } from "../scripts/agent-safe/auth/prepare-pi-store.ts";
import {
  inspectNativeAuth, nativeAuthPaths, type NativeAuthOptions, type NativeAuthPlan,
} from "../scripts/agent-safe/auth/native-auth.ts";
import { anthropicKeyPlaceholder } from "../scripts/agent-safe/auth/env-key.ts";
import {
  createNativeAuthForwarder, readNativeRefreshResponse, type NativeAuthTransactions, type NativeRefreshReceipt,
} from "../scripts/agent-safe/auth/native-forwarder.ts";
import { createPipeForwarder, servePipeOperations } from "../scripts/agent-safe/auth/pipe-transport.ts";
import { operationForTarget, decodeModelBody } from "../scripts/agent-safe/auth/tls-relay.ts";
import { zstdCompressSync } from "node:zlib";
import {
  createModelForwarder, transportLimits, validateModelRequest as validateRequest,
  type ModelRequest, type ModelPolicy,
} from "../scripts/agent-safe/auth/transport.ts";

const pythonTool = Bun.which("python3");
const opensslTool = Bun.which("openssl");
if (!pythonTool || !opensslTool) throw new Error("Auth FIFO fixtures require python3 and openssl in the project Nix shell");

const policy: ModelPolicy = {
  operations: ["anthropic.messages", "anthropic.betaMessages", "anthropic.refresh", "codex.responses", "codex.refresh"],
  models: ["fixture-model"], maxConcurrent: 2,
};
const validateModelRequest = (request: ModelRequest) => validateRequest(request, policy);
const forwardModelRequest = (
  request: ModelRequest, upstream: (url: string, init: RequestInit) => Promise<Response>,
) => createModelForwarder(policy, upstream)(request);
const encode = (text: string) => new TextEncoder().encode(text);

// Real developer auth/environment must not influence generated native-store fixtures.
async function resolveNativeAuth(options: NativeAuthOptions): Promise<NativeAuthPlan> {
  const modulePath = new URL("../scripts/agent-safe/auth/native-auth.ts", import.meta.url).pathname;
  const program = `
    import {resolveNativeAuth} from ${JSON.stringify(modulePath)};
    try { console.log(JSON.stringify({plan:await resolveNativeAuth(${JSON.stringify(options)})})); }
    catch(error) { console.log(JSON.stringify({error:error.message})); process.exitCode=1; }
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", "--eval", program], {
    cwd: tmpdir(), env: { HOME: tmpdir(), TMPDIR: tmpdir(),
      PI_CODING_AGENT_DIR: dirname(options.originalAuthPath),
      ...(options.client === "claude" ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: join(options.authRoot, "credentials") } : {}),
    }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  const result = JSON.parse(stdout) as { plan?: NativeAuthPlan; error?: string };
  if (code !== 0 || !result.plan) throw new Error(result.error ?? `Private auth fixture failed; stderr bytes ${stderr.length}`);
  return result.plan;
}
function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    operation: "anthropic.messages", headers: { "content-type": "application/json" },
    body: encode(JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: "fixture" }] })),
    signal: new AbortController().signal, ...overrides,
  };
}
const anthropicRefresh = {
  grant_type: "refresh_token", refresh_token: "fixture-refresh-not-a-secret",
  client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
};

describe("offline Pi auth-only preparation (generated fixtures only)", () => {
  test("moves original inode, retains host alias, idempotent; refuses live lock or missing confirmation", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-safe-prepare-test-"));
    try {
      const host = join(root, "host");
      await mkdir(host, { mode: 0o700 });
      const source = join(host, "auth.json");
      const directory = join(root, "auth-only");
      await writeFile(source, '{"fixture":true}', { mode: 0o600 });
      const inode = (await lstat(source)).ino;
      await expect(preparePiAuthStore({ source, directory, allPiStopped: false })).rejects.toThrow();
      await mkdir(`${source}.lock`);
      await expect(preparePiAuthStore({ source, directory, allPiStopped: true })).rejects.toThrow("Existing Pi lock");
      await rm(`${source}.lock`, { recursive: true });
      await preparePiAuthStore({ source, directory, allPiStopped: true });
      expect(await realpath(source)).toBe(join(directory, "auth.json"));
      expect((await lstat(join(directory, "auth.json"))).ino).toBe(inode);
      expect((await lstat(directory)).mode & 0o777).toBe(0o700);
      expect(await readFile(source, "utf8")).toBe('{"fixture":true}');
      await preparePiAuthStore({ source, directory, allPiStopped: true });
      await writeFile(join(directory, "unrelated-transcript"), "must reject");
      await expect(preparePiAuthStore({ source, directory, allPiStopped: true })).rejects.toThrow("Existing auth alias");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("native auth setup/doctor contract (no real credentials)", () => {
  test("doctor checks metadata only; explicit launch resolver rejects invalid JSON without exposing it", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-safe-native-doctor-"));
    try {
      const host = join(root, "host");
      await mkdir(host, { mode: 0o700 });
      const source = join(host, "auth.json");
      await writeFile(source, "fixture-sensitive-invalid-json", { mode: 0o600 });
      const authRoot = join(root, "auth-only");
      await preparePiAuthStore({ source, directory: authRoot, allPiStopped: true });
      const options = { client: "pi" as const, version: "1.10.0", provider: "anthropic",
        model: "fixture-model", allowedModels: ["fixture-model"], authRoot, originalAuthPath: source };
      expect((await inspectNativeAuth(options)).authType).toBe("uninspected");
      await expect(resolveNativeAuth(options)).rejects.toThrow(/^Invalid auth store JSON$/);
      await writeFile(join(authRoot, "auth.json"), JSON.stringify({ anthropic: {
        type: "oauth", access: "sk-ant-oat01-fixture-access", refresh: "fixture-refresh", expires: 0,
      } }));
      const plan = await resolveNativeAuth(options);
      expect(plan.authType).toBe("oauth");
      expect(plan.credentialSchemaVerified).toBe(true);
      expect(plan.authMounts).toEqual([]);
      expect(plan.authFs).toEqual({ client: "pi", sourceAuthPath: join(authRoot, "auth.json"), provider: "anthropic",
        canonicalMountPath: authRoot, fileName: "auth.json", authType: "oauth" });
      expect(JSON.stringify(plan)).not.toContain("fixture-access");
      expect(plan.privateAuthLink).toEqual({ name: "auth.json", target: join(authRoot, "auth.json") });
      await expect(inspectNativeAuth({ ...options, version: "1.5.2" })).rejects.toThrow();
      await expect(inspectNativeAuth({ ...options, model: "unapproved" })).rejects.toThrow();
      await chmod(join(authRoot, "auth.json"), 0o400);
      await expect(resolveNativeAuth(options)).rejects.toThrow("OAuth refresh requires a writable");
      await chmod(join(authRoot, "auth.json"), 0o600);
      for (const key of ["!fixture-command", "$ANTHROPIC_API_KEY", "sk-ant-oat01-not-a-literal-api-key"]) {
        await writeFile(join(authRoot, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key } }));
        await expect(resolveNativeAuth(options)).rejects.toThrow("helpers need a separate validated adapter");
      }
      await writeFile(join(authRoot, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture-literal" } }));
      await chmod(join(authRoot, "auth.json"), 0o400);
      const literal = await resolveNativeAuth(options);
      expect(literal.authType).toBe("api_key");
      expect(literal.authFs?.authType).toBe("api_key");
      expect(literal.enforcementRequired).toBe("mediated-authfs");
      expect(literal.policy.operations).toEqual(["anthropic.messages", "anthropic.betaMessages"]);
      expect(literal.authMounts).toEqual([]);
      expect(JSON.stringify(literal)).not.toContain("fixture-literal");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("Claude nested auth parent retains original alias and confines legacy sibling lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-safe-claude-prepare-"));
    try {
      const host = join(root, "host");
      await mkdir(host, { mode: 0o700 });
      const source = join(host, ".credentials.json");
      const base = join(root, "auth-only");
      await writeFile(source, JSON.stringify({ claudeAiOauth: {
        accessToken: "sk-ant-oat01-fixture-access", refreshToken: "fixture-refresh", expiresAt: 0, scopes: ["user:inference"],
      } }), { mode: 0o600 });
      await mkdir(`${host}.lock`);
      await expect(prepareClaudeAuthStore({ source, base, allClaudeStopped: true })).rejects.toThrow("Existing Claude lock");
      await rm(`${host}.lock`, { recursive: true });
      const outsideEnv = await prepareClaudeAuthStore({ source, base, allClaudeStopped: true });
      expect(outsideEnv).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: join(base, "credentials") });
      expect(await realpath(source)).toBe(join(base, "credentials", ".credentials.json"));
      const options = { client: "claude" as const, version: "2.1.232", provider: "anthropic",
        model: "fixture-model", allowedModels: ["fixture-model"], authRoot: base, originalAuthPath: source };
      await expect(inspectNativeAuth(options)).rejects.toThrow("Outside Claude must explicitly");
      const plan = await resolveNativeAuth({ ...options, claudeOutsideEnvConfirmed: true });
      expect(plan.clientEnv).toEqual(outsideEnv);
      expect(plan.authMounts).toEqual([]);
      expect(plan.authFs).toEqual({ client: "claude", sourceAuthPath: join(base, "credentials", ".credentials.json"),
        provider: "anthropic", canonicalMountPath: base, fileName: "credentials/.credentials.json", authType: "oauth" });
      await mkdir(join(base, "credentials.lock"));
      await mkdir(join(base, "credentials", ".storage-write.lock"));
      expect((await inspectNativeAuth({ ...options, claudeOutsideEnvConfirmed: true })).authType).toBe("uninspected");
      await expect(prepareClaudeAuthStore({ source, base, allClaudeStopped: true })).rejects.toThrow("Existing Claude lock");
      const modulePath = new URL("../scripts/agent-safe/auth/native-auth.ts", import.meta.url).pathname;
      const program = `
        import {strict as assert} from "node:assert";
        import {resolveNativeAuth} from ${JSON.stringify(modulePath)};
        const options=${JSON.stringify({ ...options, claudeOutsideEnvConfirmed: true })};
        process.env.CLAUDE_CODE_OAUTH_TOKEN="fixture-other-source";
        await assert.rejects(resolveNativeAuth(options),/competing auth source/);
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
        process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR="/fixture-unknown-securestorage";
        await assert.rejects(resolveNativeAuth(options),/securestorage directory differs/);
        process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR=${JSON.stringify(join(base, "credentials"))};
        process.env.CLAUDE_CONFIG_DIR="/fixture-unrelated-config-never-read";
        assert.equal((await resolveNativeAuth(options)).authType,"oauth");
      `;
      const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", "--eval", program], {
        cwd: root, env: { HOME: root, TMPDIR: root }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      expect(await child.exited).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("environment-source aliases protect unrelated credentials; dangling future project targets fail closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-safe-env-alias-"));
    try {
      const agent = join(root, "original-agent");
      await mkdir(agent, { mode: 0o700 });
      const source = join(agent, "auth.json");
      await writeFile(source, '{"other":{"type":"api_key","key":"fixture-other-do-not-import"}}', { mode: 0o600 });
      const backing = join(root, "unexpected-canonical-backing");
      await preparePiAuthStore({ source, directory: backing, allPiStopped: true });
      const plan = await inspectNativeAuth({ client: "pi", version: "1.10.0", provider: "anthropic",
        model: "fixture-model", allowedModels: ["fixture-model"], authSource: "anthropic_api_key_env",
        authRoot: join(root, "reserved-auth-root"), originalAuthPath: source });
      expect(plan.protectedPaths).toContain(source);
      expect(plan.protectedPaths).toContain(agent);
      expect(plan.protectedPaths).toContain(join(backing, "auth.json"));
      expect(plan.protectedPaths).toContain(backing);
      expect(plan.authMounts).toEqual([]);
      expect(JSON.stringify(plan)).not.toContain("fixture-other-do-not-import");
      const project = join(root, "ordinary-rw-project");
      await mkdir(project, { mode: 0o700 });
      await rm(source);
      await symlink(join(project, "future-auth.json"), source);
      await expect(inspectNativeAuth({ client: "pi", version: "1.10.0", provider: "anthropic",
        model: "fixture-model", allowedModels: ["fixture-model"], authSource: "anthropic_api_key_env",
        authRoot: join(root, "reserved-auth-root"), originalAuthPath: source })).rejects.toThrow("Dangling auth aliases");
      await expect(lstat(join(project, "future-auth.json"))).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("explicit environment-key metadata plan reads no key and grants no auth filesystem", async () => {
    const plan = await inspectNativeAuth({ client: "claude", version: "2.1.232", provider: "anthropic",
      model: "fixture-model", allowedModels: ["fixture-model"], authSource: "anthropic_api_key_env",
      authRoot: "/fixture/unused", originalAuthPath: "/fixture/absent", });
    expect(plan.authSource).toBe("anthropic_api_key_env");
    expect(plan.enforcementRequired).toBe("host-env-key-injection");
    expect(plan.authMounts).toEqual([]);
    expect(plan.authFs).toBeUndefined();
    expect(plan.privateAuthLink).toBeUndefined();
    expect(plan.clientEnv).toEqual({ ANTHROPIC_API_KEY: anthropicKeyPlaceholder });
    expect(plan.policy.operations).toEqual(["anthropic.messages", "anthropic.betaMessages"]);
  });

  test("host env signer privately injects the existing key and never falls back from OAuth or ambiguous sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-safe-env-key-"));
    try {
      const source = join(root, "auth.json");
      await writeFile(source, "{}", { mode: 0o600 });
      const native = new URL("../scripts/agent-safe/auth/native-auth.ts", import.meta.url).pathname;
      const signer = new URL("../scripts/agent-safe/auth/env-key.ts", import.meta.url).pathname;
      const options = { client: "pi", version: "1.10.0", provider: "anthropic", model: "fixture-model",
        allowedModels: ["fixture-model"], authRoot: root, originalAuthPath: source, authSource: "anthropic_api_key_env" };
      const program = `
        import {strict as assert} from "node:assert";
        import {writeFile} from "node:fs/promises";
        import {resolveNativeAuth} from ${JSON.stringify(native)};
        import {createAnthropicEnvForwarder,anthropicKeyPlaceholder} from ${JSON.stringify(signer)};
        const options=${JSON.stringify(options)};
        const secret=process.env.ANTHROPIC_API_KEY;
        const plan=await resolveNativeAuth(options);
        assert.equal(JSON.stringify(plan).includes(secret),false);
        assert.equal(plan.clientEnv.ANTHROPIC_API_KEY,anthropicKeyPlaceholder);
        let calls=0;
        const forward=createAnthropicEnvForwarder(plan.policy,async(url,init)=>{
          calls++; assert.equal(url,"https://api.anthropic.com/v1/messages?beta=true");
          const headers=new Headers(init.headers);
          assert.equal(headers.get("x-api-key"),secret); assert.equal(headers.get("authorization"),null);
          return new Response("fixture-signed");
        });
        const request={operation:"anthropic.betaMessages",headers:{Authorization:"Bearer forged","X-API-KEY":"forged"},
          body:new TextEncoder().encode('{"model":"fixture-model"}'),signal:new AbortController().signal};
        assert.equal(await(await forward(request)).text(),"fixture-signed");
        await assert.rejects(forward({...request,operation:"anthropic.refresh"})); assert.equal(calls,1);
        delete process.env.ANTHROPIC_API_KEY;
        await assert.rejects(resolveNativeAuth(options),/Existing ANTHROPIC_API_KEY/);
        process.env.ANTHROPIC_API_KEY=secret; process.env.ANTHROPIC_AUTH_TOKEN="fixture-other-auth";
        await assert.rejects(resolveNativeAuth(options),/Ambiguous native auth environment/);
        delete process.env.ANTHROPIC_AUTH_TOKEN;
        process.env.ANTHROPIC_BASE_URL="https://fixture.invalid";
        await assert.rejects(resolveNativeAuth(options),/Custom Anthropic endpoints/);
        delete process.env.ANTHROPIC_BASE_URL;
        process.env.CLAUDE_CODE_USE_BEDROCK="true";
        await assert.rejects(resolveNativeAuth({...options,client:"claude",version:"2.1.232"}),/Cloud-provider auth/);
        delete process.env.CLAUDE_CODE_USE_BEDROCK;
        await writeFile(options.originalAuthPath,JSON.stringify({anthropic:{type:"oauth",access:"sk-ant-oat01-fixture",refresh:"fixture",expires:0}}));
        await assert.rejects(resolveNativeAuth(options),/stored credentials take precedence/);
        assert.equal((await resolveNativeAuth({...options,authSource:"native_store"})).authType,"oauth");
        process.env.PI_CODING_AGENT_DIR="/fixture-unknown-outside-agent";
        await assert.rejects(resolveNativeAuth({...options,authSource:"native_store"}),/Outside Pi auth directory/);
      `;
      const child = Bun.spawn([process.execPath, "--eval", program], {
        cwd: root, env: { HOME: root, TMPDIR: root, PI_CODING_AGENT_DIR: root,
          ANTHROPIC_API_KEY: "sk-ant-api03-existing-host-fixture" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      expect(code).toBe(0);
      expect(stdout).toBe("");
      expect(stderr).toBe("");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("fixed paths derive only from supplied trusted account home", () => {
    expect(nativeAuthPaths("/account", "pi")).toEqual({
      authRoot: "/account/.local/share/agent-safe/auth/pi", originalAuthPath: "/account/.pi/agent/auth.json",
    });
  });
});

describe("host-only native auth binding and refresh receipts (generated fixtures)", () => {
  const source = { client: "pi", provider: "anthropic" } as const;
  const fields = { access_token: "sk-ant-oat01-fixture-new", refresh_token: "fixture-new-refresh", expires_in: 3600 };
  const fakeHandle = (overrides: Partial<NativeAuthTransactions> = {}): NativeAuthTransactions => ({
    getInferenceBinding: async () => ({ headers: { authorization: "Bearer sk-ant-oat01-fixture-selected" }, scopes: ["user:inference"] }),
    beginRefresh: async () => "fixture-nonce", commitReceipt: async () => {}, cancelReceipt: async () => {}, ...overrides,
  });

  test("native expiry derivation is relative, Pi requires rotated refresh; Claude retains omitted refresh/expiry", async () => {
    const pi = await readNativeRefreshResponse(source, Response.json(fields), "fixture-old-refresh");
    expect(pi.receipt).toEqual({ access: fields.access_token, refresh: fields.refresh_token,
      expiresInMs: 3_600_000, earlyExpiryMs: 300_000 });
    const codex = await readNativeRefreshResponse({ client: "pi", provider: "openai-codex" },
      Response.json({ ...fields, access_token: "e30.eyJleHAiOjF9.c2ln" }), "fixture-old-refresh");
    expect(codex.receipt.expiresInMs).toBe(3_600_000);
    expect(codex.receipt.earlyExpiryMs).toBe(0);
    const claude = await readNativeRefreshResponse({ client: "claude", provider: "anthropic" },
      Response.json({ access_token: fields.access_token, expires_in: 3600, scope: "user:inference", refresh_token_expires_in: 7200 }),
      "fixture-old-refresh", ["user:inference"]);
    expect(claude.receipt).toEqual({ access: fields.access_token, refresh: "fixture-old-refresh",
      expiresInMs: 3_600_000, earlyExpiryMs: 0, refreshExpiresInMs: 7_200_000 });
    const retained = await readNativeRefreshResponse({ client: "claude", provider: "anthropic" },
      Response.json({ ...fields, scope: "user:inference" }), "fixture-old-refresh", ["user:inference"]);
    expect(Object.hasOwn(retained.receipt, "refreshExpiresInMs")).toBe(false);
    await expect(readNativeRefreshResponse(source, Response.json({ access_token: fields.access_token, expires_in: 3600 }), "fixture-old"))
      .rejects.toThrow("Native refresh response refused");
    await expect(readNativeRefreshResponse(source, Response.json({ ...fields, expires_in: "3600" }), "fixture-old"))
      .rejects.toThrow("Native refresh response refused");
    await expect(readNativeRefreshResponse({ client: "claude", provider: "anthropic" },
      Response.json({ ...fields, scope: "user:profile" }), "fixture-old", ["user:inference"]))
      .rejects.toThrow("Native refresh response refused");
    let cancelled = false;
    const oversized = new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(65_537)); },
      cancel() { cancelled = true; } }));
    await expect(readNativeRefreshResponse(source, oversized, "fixture-old")).rejects.toThrow("Native refresh response refused");
    expect(cancelled).toBe(true);
  });

  test("refresh begins before upstream and cannot release tokens before receipt ACK", async () => {
    const events: string[] = [];
    let acknowledge!: () => void;
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    let receiptReady!: (receipt: NativeRefreshReceipt) => void;
    const receiptStarted = new Promise<NativeRefreshReceipt>(resolve => { receiptReady = resolve; });
    const handle = fakeHandle({
      beginRefresh: async digest => { expect(digest).toBe(createHash("sha256").update(anthropicRefresh.refresh_token).digest("hex")); events.push("begin"); return "fixture-nonce"; },
      commitReceipt: async (nonce, receipt) => { expect(nonce).toBe("fixture-nonce"); events.push("commit"); receiptReady(receipt); await ack; events.push("ack"); },
      cancelReceipt: async () => { events.push("cancel"); },
    });
    const forward = createModelForwarder({ ...policy, maxConcurrent: 1 }, async (_url, init) => {
      events.push("post");
      const headers = new Headers(init.headers);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("x-api-key")).toBe(false);
      expect(headers.has("chatgpt-account-id")).toBe(false);
      const forwarded = new TextDecoder().decode(init.body as Uint8Array);
      expect(JSON.parse(forwarded)).toEqual(anthropicRefresh);
      expect(forwarded).not.toContain("fixture-attacker");
      return Response.json(fields);
    }, { nativeAuth: createNativeAuthForwarder(source, handle) });
    let released = false;
    const pending = forward(request({ operation: "anthropic.refresh", body: encode(
      '{"grant_type":"refresh_token","client_id":"' + anthropicRefresh.client_id + '","refresh_token":"fixture-attacker","refresh_token":"' + anthropicRefresh.refresh_token + '"}',
    ),
      headers: { "content-type": "application/json", authorization: "Bearer fixture-attacker", "x-api-key": "fixture-attacker", "chatgpt-account-id": "fixture-attacker" },
    })).then(response => { released = true; return response; });
    const receipt = await receiptStarted;
    expect(receipt.access).toBe(fields.access_token);
    expect(released).toBe(false);
    await expect(forward(request())).rejects.toThrow("Model concurrency limit");
    acknowledge();
    expect(await (await pending).json()).toEqual(fields);
    expect(events).toEqual(["begin", "post", "commit", "ack"]);
  });

  test("inference binds the selected account/key; failed refresh cancels and cannot stamp a receipt", async () => {
    let upstreamCalls = 0;
    const codex = createModelForwarder(policy, async (_url, init) => {
      upstreamCalls++;
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer fixture-selected-codex");
      expect(headers.get("chatgpt-account-id")).toBe("fixture-selected-account");
      expect(headers.has("x-api-key")).toBe(false);
      return new Response("fixture");
    }, { nativeAuth: createNativeAuthForwarder({ client: "pi", provider: "openai-codex" }, fakeHandle({
      getInferenceBinding: async () => ({ headers: { authorization: "Bearer fixture-selected-codex", "chatgpt-account-id": "fixture-selected-account" } }),
    })) });
    await (await codex(request({ operation: "codex.responses", headers: { authorization: "Bearer fixture-attacker",
      "chatgpt-account-id": "fixture-attacker", "x-api-key": "fixture-attacker" } }))).text();
    const literal = createModelForwarder(policy, async (_url, init) => {
      const headers = new Headers(init.headers);
      expect(headers.get("x-api-key")).toBe("sk-ant-api03-fixture-stored");
      expect(headers.has("authorization")).toBe(false);
      return new Response("fixture");
    }, { nativeAuth: createNativeAuthForwarder(source, fakeHandle({
      getInferenceBinding: async () => ({ headers: { "x-api-key": "sk-ant-api03-fixture-stored" } }),
    })) });
    await (await literal(request({ headers: { authorization: "Bearer fixture-attacker" } }))).text();
    let cancelled = 0;
    let committed = 0;
    const failed = createModelForwarder(policy, async () => Response.json({ error: "invalid_grant" }, { status: 400 }), {
      nativeAuth: createNativeAuthForwarder(source, fakeHandle({ cancelReceipt: async () => { cancelled++; }, commitReceipt: async () => { committed++; } })),
    });
    const response = await failed(request({ operation: "anthropic.refresh", body: encode(JSON.stringify(anthropicRefresh)) }));
    expect(response.status).toBe(400);
    await response.body!.cancel();
    expect(cancelled).toBe(1);
    expect(committed).toBe(0);
    expect(upstreamCalls).toBe(1);
  });

  test("Claude scopes bind at begin before POST; malformed replies and failed ACK cancel without token delivery", async () => {
    let posts = 0;
    let cancelled = 0;
    let receipt: NativeRefreshReceipt | undefined;
    const handle = fakeHandle({
      beginRefresh: async (_digest, scope) => { if (scope !== "user:inference") throw new Error("Canonical scope mismatch"); return "fixture-nonce"; },
      commitReceipt: async (_nonce, value) => { receipt = value; },
      cancelReceipt: async () => { cancelled++; },
    });
    const forward = createModelForwarder(policy, async () => { posts++; return Response.json({
      access_token: fields.access_token, expires_in: 3600, scope: "user:inference",
    }); }, { nativeAuth: createNativeAuthForwarder({ client: "claude", provider: "anthropic" }, handle) });
    const scoped = (scope: string) => request({ operation: "anthropic.refresh", body: encode(JSON.stringify({ ...anthropicRefresh, scope })) });
    await expect(forward(scoped("user:profile"))).rejects.toThrow("Model transport refused or failed");
    expect(posts).toBe(0);
    await (await forward(scoped("user:inference"))).body!.cancel();
    expect(receipt?.refresh).toBe(anthropicRefresh.refresh_token);
    expect(posts).toBe(1);
    const badAck = createModelForwarder(policy, async () => Response.json(fields), {
      nativeAuth: createNativeAuthForwarder(source, fakeHandle({
        commitReceipt: async () => { throw new Error("fixture-sensitive-private-RPC-error"); },
        cancelReceipt: async () => { cancelled++; },
      })),
    });
    await expect(badAck(request({ operation: "anthropic.refresh", body: encode(JSON.stringify(anthropicRefresh)) })))
      .rejects.toThrow("Model transport refused or failed");
    expect(cancelled).toBe(1);
    const badReply = createModelForwarder(policy, async () => Response.json({ access_token: fields.access_token }), {
      nativeAuth: createNativeAuthForwarder(source, fakeHandle({ cancelReceipt: async () => { cancelled++; } })),
    });
    await expect(badReply(request({ operation: "anthropic.refresh", body: encode(JSON.stringify(anthropicRefresh)) })))
      .rejects.toThrow("Model transport refused or failed");
    expect(cancelled).toBe(2);
  });
});

describe("bounded model operation transport (not native client integration)", () => {
  test("fixed HTTPS endpoints; no caller URL, CONNECT, prefix or prototype routes", () => {
    expect(validateModelRequest(request()).url).toBe("https://api.anthropic.com/v1/messages");
    expect(validateModelRequest(request({ operation: "anthropic.betaMessages" })).url)
      .toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(() => validateModelRequest(request({ operation: "openai.responses" }))).toThrow();
    expect(validateRequest(request({ operation: "openai.responses" }), {
      ...policy, operations: ["openai.responses"],
    }).url).toBe("https://api.openai.com/v1/responses");
    for (const operation of ["https://evil.invalid", "CONNECT", "toString", "__proto__", "anthropic.messages/../x"]) {
      expect(() => validateModelRequest(request({ operation: operation as ModelRequest["operation"] }))).toThrow();
    }
  });

  test("TLS route classifier denies GET, path/query tricks, other ports and authorities", () => {
    expect(operationForTarget("api.anthropic.com:443", "POST", "/v1/messages?beta=true"))
      .toBe("anthropic.betaMessages");
    for (const [authority, method, path] of [
      ["evil.invalid:443", "POST", "/v1/messages"],
      ["api.anthropic.com:444", "POST", "/v1/messages"],
      ["api.anthropic.com:443", "GET", "/v1/messages"],
      ["api.anthropic.com:443", "POST", "https://evil.invalid/v1/messages"],
      ["api.anthropic.com:443", "POST", "/v1/messages?url=https://evil.invalid"],
      ["api.anthropic.com:443", "POST", "/v1/../v1/messages"],
    ]) expect(() => operationForTarget(authority, method, path)).toThrow("Route denied");
  });

  test("native Codex zstd decoding is operation-specific and capped after decompression", () => {
    const body = Buffer.from('{"model":"fixture-model"}');
    expect(decodeModelBody("codex.responses", "zstd", zstdCompressSync(body))).toEqual(body);
    expect(() => decodeModelBody("anthropic.messages", "zstd", zstdCompressSync(body))).toThrow();
    expect(() => decodeModelBody("codex.responses", "gzip", body)).toThrow();
    const bomb = zstdCompressSync(Buffer.alloc(transportLimits.requestBytes + 1));
    expect(() => decodeModelBody("codex.responses", "zstd", bomb)).toThrow();
  });

  test("header boundary rejects forwarding, host overrides, cookies, injection and duplicates", () => {
    for (const name of ["host", "proxy-authorization", "connection", "upgrade", "cookie", "x-forwarded-host"]) {
      expect(() => validateModelRequest(request({ headers: { [name]: "fixture" } }))).toThrow();
    }
    for (const value of ["fixture\r\nx-host: evil", "fixture\0", "x".repeat(16385)]) {
      expect(() => validateModelRequest(request({ headers: { authorization: value } }))).toThrow();
    }
    expect(() => validateModelRequest(request({ headers: { Authorization: "a", authorization: "b" } }))).toThrow();
  });

  test("upstream JSON uses exactly the validated model/refresh interpretation and parser", async () => {
    const bodies: string[] = [];
    const forward = createModelForwarder(policy, async (_url, init) => {
      expect(new Headers(init.headers).get("content-type")).toBe("application/json");
      bodies.push(new TextDecoder().decode(init.body as Uint8Array));
      return new Response("fixture");
    });
    await (await forward(request({ headers: { "content-type": "application/x-www-form-urlencoded" },
      body: encode('{"model":"forbidden","model":"fixture-model","tool":{"text":"a\\n\\u0042"}}') }))).text();
    expect(bodies[0]).toBe(JSON.stringify({ model: "fixture-model", tool: { text: "a\nB" } }));
    await (await forward(request({ operation: "anthropic.refresh", body: encode(
      '{"grant_type":"authorization_code","grant_type":"refresh_token","client_id":"other","client_id":"9d1c250a-e61b-44d9-88ed-5944d1962f5e","refresh_token":"fixture-attacker","refresh_token":"fixture-refresh"}',
    ) }))).text();
    expect(bodies[1]).toBe(JSON.stringify({ grant_type: "refresh_token",
      client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", refresh_token: "fixture-refresh" }));
    const expanded = encode('{"model":"fixture-model","input":[' + Array(420_000).fill("1e19").join(",") + "]}");
    expect(expanded.byteLength).toBeLessThan(transportLimits.requestBytes);
    expect(() => validateModelRequest(request({ body: expanded }))).toThrow("Normalized request exceeds limit");
    expect(bodies).toHaveLength(2);
  });

  test("model and operation policy cannot expand after construction; concurrency held until body finishes", async () => {
    const mutablePolicy = { operations: [...policy.operations], models: ["fixture-model"], maxConcurrent: 1 };
    const forward = createModelForwarder(mutablePolicy, async () => new Response("fixture"));
    mutablePolicy.models.push("other-model");
    await expect(forward(request({ body: encode('{"model":"other-model"}') }))).rejects.toThrow();
    const first = await forward(request());
    await expect(forward(request())).rejects.toThrow("Model concurrency limit");
    expect(await first.text()).toBe("fixture");
    const second = await forward(request());
    await second.body!.cancel();
    const third = await forward(request());
    await third.body!.cancel();
  });

  test("HTTP-framed operation pipe streams responses and never opens a TCP socket", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    const upstreamUrls: string[] = [];
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      createModelForwarder(policy, async (url, init) => {
        upstreamUrls.push(url);
        expect(JSON.parse(new TextDecoder().decode(init.body as Uint8Array)).model).toBe("fixture-model");
        return new Response("fixture-stream", { headers: { "content-type": "text/event-stream", "retry-after": "0" } });
      }));
    const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } }, policy);
    try {
      for (let iteration = 0; iteration < 2; iteration++) {
        const response = await guest.forward(request({
          operation: iteration === 0 ? "anthropic.messages" : "anthropic.betaMessages",
        }));
        expect(response.headers.get("retry-after")).toBe("0");
        expect(await response.text()).toBe("fixture-stream");
      }
      expect(upstreamUrls).toEqual([
        "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/messages?beta=true",
      ]);
    } finally {
      guest.close(); host.close(); requests.destroy(); responses.destroy();
    }
  });

  test("host pipe canonicalizes hostile raw JSON before a trusted worker callback", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    let captured: ModelRequest | undefined;
    let wire = "";
    const marker = "fixture-parser-ok";
    const finished = new Promise<void>(resolve => responses.on("data", chunk => {
      wire += chunk.toString();
      if (wire.includes(marker) || wire.includes("Model route refused")) resolve();
    }));
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      async incoming => { captured = incoming; return new Response(marker); });
    try {
      const body = '{"model":"forbidden","model":"fixture-model","tool":{"text":"unchanged"}}';
      requests.write(`POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      await finished;
      expect(captured?.headers["content-type"]).toBe("application/json");
      expect(new TextDecoder().decode(captured?.body)).toBe(JSON.stringify({ model: "fixture-model", tool: { text: "unchanged" } }));
    } finally { host.close(); requests.destroy(); responses.destroy(); }
  });

  test("native OAuth refresh and inference reuse one pipe across distinct fixed authorities", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    const urls: string[] = [];
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      createModelForwarder(policy, async url => { urls.push(url); return new Response("fixture"); }));
    const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } }, policy);
    try {
      for (const operation of ["anthropic.refresh", "anthropic.betaMessages", "anthropic.refresh", "anthropic.messages"] as const) {
        const response = await guest.forward(request({ operation,
          body: operation === "anthropic.refresh" ? encode(JSON.stringify(anthropicRefresh)) : request().body,
        }));
        expect(await response.text()).toBe("fixture");
      }
      expect(urls).toEqual([
        "https://platform.claude.com/v1/oauth/token", "https://api.anthropic.com/v1/messages?beta=true",
        "https://platform.claude.com/v1/oauth/token", "https://api.anthropic.com/v1/messages",
      ]);
    } finally { guest.close(); host.close(); requests.destroy(); responses.destroy(); }
  });

  test("persistent operation pipe cleans error listeners across repeated native requests", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    const makeDuplex = Duplex.from.bind(Duplex);
    let guestStream: Duplex | undefined;
    const factory = spyOn(Duplex, "from").mockImplementation(source => {
      const stream = makeDuplex(source);
      if (source && typeof source === "object" && "readable" in source && source.readable === responses) {
        guestStream = stream;
      }
      return stream;
    });
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      createModelForwarder(policy, async () => new Response("fixture")));
    const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } }, policy);
    factory.mockRestore();
    if (!guestStream) throw new Error("Guest operation stream not observed");
    let stableListeners = 0;
    try {
      for (let iteration = 0; iteration < 30; iteration++) {
        const freed = new Promise<void>(resolve => guestStream!.once("free", resolve));
        expect(await (await guest.forward(request())).text()).toBe("fixture");
        await freed;
        const listeners = guestStream.listenerCount("error");
        if (iteration === 0) stableListeners = listeners;
        expect(listeners).toBe(stableListeners);
      }
      const closed = new Promise<void>(resolve => guestStream!.once("close", resolve));
      guest.close();
      await closed;
      expect(guestStream.listenerCount("error")).toBeLessThanOrEqual(stableListeners);
    } finally {
      factory.mockRestore(); guest.close(); host.close(); requests.destroy(); responses.destroy();
    }
  });

  test("terminal SSE cancellation before HTTP EOF drains framing and keeps the same physical operation pipe", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    const terminal = 'event: response.completed\r\ndata: {"type":"response.completed"}\r\n\r\n';
    let finish!: () => void;
    let calls = 0;
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      async () => {
        calls++;
        return new Response(calls === 1 ? new ReadableStream({ start(controller) {
          controller.enqueue(encode(terminal.slice(0, 9)));
          controller.enqueue(encode(terminal.slice(9))); finish = () => controller.close();
        } }) : terminal, { headers: { "content-type": "text/event-stream" } });
      });
    const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } }, policy);
    try {
      const abort = new AbortController();
      const response = await guest.forward(request({ operation: "codex.responses", signal: abort.signal }));
      const reader = response.body!.getReader();
      let received = "";
      while (!received.endsWith("\r\n\r\n")) received += new TextDecoder().decode((await reader.read()).value);
      expect(received).toBe(terminal);
      abort.abort();
      const cancelled = reader.cancel();
      await expect(guest.forward(request())).rejects.toThrow("Operation pipe busy");
      finish();
      await cancelled;
      expect(await (await guest.forward(request({ operation: "codex.responses" }))).text()).toBe(terminal);
    } finally { guest.close(); host.close(); requests.destroy(); responses.destroy(); }
  });

  test("nonterminal text and undispatched event headers cannot turn midstream abort into drain", async () => {
    for (const partial of [
      'data: {"text":"event: response.completed"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed"}\n',
    ]) {
      const requests = new PassThrough();
      const responses = new PassThrough();
      const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
        async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(encode(partial)); } }),
          { headers: { "content-type": "text/event-stream" } }));
      const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } }, policy);
      try {
        const abort = new AbortController();
        const response = await guest.forward(request({ operation: "codex.responses", signal: abort.signal }));
        const reader = response.body!.getReader();
        expect((await reader.read()).done).toBe(false);
        abort.abort();
        await reader.cancel().catch(() => undefined);
        await expect(guest.forward(request())).rejects.toThrow();
      } finally { guest.close(); host.close(); requests.destroy(); responses.destroy(); }
    }
  });

  test("terminal drain cannot exceed the existing response byte budget", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    let tail!: () => void;
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      async () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encode('event: response.completed\ndata: {}\n\n'));
        tail = () => { controller.enqueue(new Uint8Array(transportLimits.responseBytes)); controller.close(); };
      } }), { headers: { "content-type": "text/event-stream" } }));
    const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } }, policy);
    try {
      const response = await guest.forward(request({ operation: "codex.responses" }));
      const reader = response.body!.getReader();
      await reader.read();
      const draining = reader.cancel();
      tail();
      await draining;
      await expect(guest.forward(request())).rejects.toThrow();
    } finally { guest.close(); host.close(); requests.destroy(); responses.destroy(); }
  });

  test("operation bridge works over subprocess stdio streams with bounded chunks", async () => {
    const modulePath = new URL("../scripts/agent-safe/auth/pipe-transport.ts", import.meta.url).pathname;
    const program = `
      import { createPipeForwarder } from ${JSON.stringify(modulePath)};
      const guest = createPipeForwarder({ input: process.stdin, write: data => new Promise((resolve, reject) => {
        process.stdout.write(data, error => error ? reject(error) : resolve());
      }) }, ${JSON.stringify(policy)});
      const response = await guest.forward({ operation: "anthropic.messages", headers: {"content-type":"application/json"},
        body: new TextEncoder().encode('{"model":"fixture-model"}'), signal: new AbortController().signal });
      const body = await response.text();
      guest.close();
      process.exit(body.length === 1024 * 1024 ? 0 : 1);
    `;
    const child = Bun.spawn([process.execPath, "--eval", program], {
      env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    let largestChunk = 0;
    const host = servePipeOperations({ input: child.stdout, write: async data => {
      largestChunk = Math.max(largestChunk, data.length);
      child.stdin.write(data);
      await child.stdin.flush();
    } }, policy, createModelForwarder(policy, async () => new Response("x".repeat(1024 * 1024))));
    try {
      expect(await child.exited).toBe(0);
      expect(await new Response(child.stderr).text()).toBe("");
      expect(largestChunk).toBeLessThanOrEqual(64 * 1024);
    } finally {
      host.close(); child.kill();
    }
  });

  test("actual FIFO model HTTP roundtrip carries large requests and streamed responses", async () => {
    const modulePath = new URL("../scripts/agent-safe/auth/pipe-transport.ts", import.meta.url).pathname;
    const transportPath = new URL("../scripts/agent-safe/auth/transport.ts", import.meta.url).pathname;
    const common = `
      import { Socket } from "node:net";
      import { Readable } from "node:stream";
      const input = Readable.fromWeb(Bun.file(Number(process.env.READ_FD)).stream());
      const output = new Socket({ fd:Number(process.env.WRITE_FD), readable:false, writable:true });
      const pipe = { input, write: data => new Promise((resolve,reject) => {
        output.write(data, error => error ? reject(error) : resolve());
      }) };
    `;
    const hostProgram = common + `
      import { servePipeOperations } from ${JSON.stringify(modulePath)};
      import { createModelForwarder } from ${JSON.stringify(transportPath)};
      const host = servePipeOperations(pipe, ${JSON.stringify(policy)}, createModelForwarder(${JSON.stringify(policy)},
        async (url,init) => {
          const body=JSON.parse(new TextDecoder().decode(init.body));
          if(body.input.length!==128*1024) throw Error("Request was truncated");
          return new Response("data: "+"x".repeat(128*1024)+"\\n\\n",{headers:{"content-type":"text/event-stream"}});
        }));
      await host.closed;
      output.destroy();
    `;
    const guestProgram = common + `
      import { createPipeForwarder } from ${JSON.stringify(modulePath)};
      const guest = createPipeForwarder(pipe, ${JSON.stringify(policy)});
      const response=await guest.forward({operation:"anthropic.messages",headers:{"content-type":"application/json"},
        body:new TextEncoder().encode(JSON.stringify({model:"fixture-model",input:"x".repeat(128*1024)})),
        signal:new AbortController().signal});
      const text=await response.text();
      guest.close(); input.destroy(); output.destroy();
      process.exitCode=text.length===128*1024+8 ? 0 : 3;
    `;
    const launcher = `
import os, subprocess, sys
rr,rw=os.pipe()
sr,sw=os.pipe()
host=subprocess.Popen([sys.argv[1],'--eval',sys.argv[2]],env={'READ_FD':str(rr),'WRITE_FD':str(sw)},pass_fds=(rr,sw))
guest=subprocess.Popen([sys.argv[1],'--eval',sys.argv[3]],env={'READ_FD':str(sr),'WRITE_FD':str(rw)},pass_fds=(sr,rw))
for fd in [rr,rw,sr,sw]: os.close(fd)
guest_code=guest.wait()
host_code=host.wait()
sys.exit(guest_code or host_code)
`;
    const child = spawn(pythonTool, ["-I", "-c", launcher, process.execPath, hostProgram, guestProgram], {
      env: {}, stdio: ["ignore", "pipe", "pipe"],
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject); child.once("exit", resolve);
    });
    expect(code).toBe(0);
  });

  test("private PID namespace descendants cannot reopen six retained bootstrap FIFO authorities, including via PID 1", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-safe-bootstrap-test-"));
    try {
      const key = join(root, "key.pem");
      const cert = join(root, "cert.pem");
      const certificate = Bun.spawn([opensslTool, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-days", "1", "-keyout", key, "-out", cert, "-subj", "/CN=fixture"], {
        env: { OPENSSL_CONF: "/dev/null" }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      });
      expect(await certificate.exited).toBe(0);
      const bootstrap = new URL("../scripts/agent-safe/auth/bootstrap.ts", import.meta.url).pathname;
      const target = `
        import { readdir, stat, open } from "node:fs/promises";
        import { constants } from "node:fs";
        if (process.argv[5] !== "descendant") {
          const descendant = Bun.spawn([process.execPath,"--no-env-file","--config=/dev/null",import.meta.path,
            ...process.argv.slice(2),"descendant"],{env:{},stdin:"ignore",stdout:"inherit",stderr:"inherit"});
          process.exit(await descendant.exited);
        }
        const forbidden = JSON.parse(process.argv[2]);
        const blocked = process.argv[3] === "hardened";
        const bootstrapPid = process.argv[4];
        for (const lane of ["RELAY","ACCESS","GITHUB"]) {
          if (process.env["AGENT_SAFE_"+lane+"_READ_FD"] || process.env["AGENT_SAFE_"+lane+"_WRITE_FD"]) process.exit(2);
        }
        for (const fd of await readdir("/proc/self/fd")) {
          let info;
          try { info = await stat("/proc/self/fd/" + fd); } catch (error) {
            if (error.code === "ENOENT") continue; throw error;
          }
          if (forbidden.includes(info.dev + ":" + info.ino)) process.exit(3);
        }
        const pids = (await readdir("/proc")).filter(name => /^[0-9]+$/.test(name));
        if (!pids.includes("1") || !pids.includes(bootstrapPid) || bootstrapPid === "1") process.exit(4);
        const found = new Set();
        for (const pid of pids) {
          let listed = [];
          try { listed = await readdir("/proc/"+pid+"/fd"); } catch(error) {
            if (!["EACCES","EPERM","ENOENT"].includes(error.code)) throw error;
          }
          const candidates = new Set([...listed,...Array.from({length:128},(_,index)=>String(index))]);
          for (const fd of candidates) {
            let opened;
            try {
              opened = await open("/proc/"+pid+"/fd/"+fd,constants.O_RDONLY|constants.O_NONBLOCK);
              const info = await opened.stat();
              const identity = info.dev+":"+info.ino;
              if (forbidden.includes(identity)) found.add(identity);
            } catch(error) {
              if (!["EACCES","EPERM","ENOENT","ENXIO","ENODEV","EIO"].includes(error.code)) throw error;
            } finally { await opened?.close(); }
          }
        }
        if (blocked ? found.size !== 0 : found.size !== 6) process.exit(5);
      `;
      const nativeProbe = join(root, "native-fd-probe.ts");
      await writeFile(nativeProbe, target, { mode: 0o600 });
      const program = `
        import { readFile, readlink, stat } from "node:fs/promises";
        import { runNativeThroughRelay, hardenBootstrapProcess } from ${JSON.stringify(bootstrap)};
        const readFd = Number(process.env.AGENT_SAFE_RELAY_READ_FD);
        const writeFd = Number(process.env.AGENT_SAFE_RELAY_WRITE_FD);
        const names = ["RELAY","ACCESS","GITHUB"].flatMap(lane => ["READ","WRITE"].map(direction => "AGENT_SAFE_"+lane+"_"+direction+"_FD"));
        const descriptors = names.map(name => Number(process.env[name]));
        if (new Set(descriptors).size !== 6) throw Error("Expected six distinct descriptors");
        const links = await Promise.all(descriptors.map(fd => readlink("/proc/self/fd/"+fd)));
        if (!links.every(link => link.startsWith("pipe:["))) throw Error("Expected actual anonymous FIFO pipes");
        const forbidden = await Promise.all(descriptors.map(async fd => {
          const info = await stat("/proc/self/fd/"+fd); return info.dev + ":" + info.ino;
        }));
        if (new Set(forbidden).size !== 6) throw Error("Expected six independent FIFO objects");
        const nativeArgs = [process.execPath,"--no-env-file","--config=/dev/null",${JSON.stringify(nativeProbe)},JSON.stringify(forbidden)];
        const control = Bun.spawn([...nativeArgs,"control",String(process.pid)],{env:{},stdin:"ignore",stdout:"inherit",stderr:"inherit"});
        if (await control.exited !== 0) throw Error("Parent-FD positive control failed");
        hardenBootstrapProcess();
        for (const fd of descriptors) {
          const info = await stat("/proc/self/fd/"+fd);
          if (!forbidden.includes(info.dev+":"+info.ino)) throw Error("Hardening closed a retained authority");
        }
        const code = await runNativeThroughRelay({ argv: [...nativeArgs,"hardened",String(process.pid)],
          env: Object.fromEntries(names.map(name => [name, process.env[name]])), cwd:${JSON.stringify(root)},
          access: {readFd:Number(process.env.AGENT_SAFE_ACCESS_READ_FD),writeFd:Number(process.env.AGENT_SAFE_ACCESS_WRITE_FD),session:"fixture-access-session"},
          key:await readFile(${JSON.stringify(key)},"utf8"),cert:await readFile(${JSON.stringify(cert)},"utf8"),
          caPath:${JSON.stringify(cert)},policy:${JSON.stringify(policy)},readFd,writeFd });
        process.exitCode=code;
      `;
      const launcher = `
import os, subprocess, sys
env, inherited, descriptors = {}, [], []
for lane in ['RELAY', 'ACCESS', 'GITHUB']:
    request_read, request_write = os.pipe()
    response_read, response_write = os.pipe()
    descriptors.extend([request_read, request_write, response_read, response_write])
    inherited.extend([response_read, request_write])
    env['AGENT_SAFE_' + lane + '_READ_FD'] = str(response_read)
    env['AGENT_SAFE_' + lane + '_WRITE_FD'] = str(request_write)
command = ['/usr/bin/bwrap','--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL',
    '--ro-bind','/nix/store','/nix/store','--ro-bind','/usr','/usr',
    '--ro-bind','/lib','/lib','--ro-bind','/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp',
    '--ro-bind',sys.argv[4],sys.argv[4],'--ro-bind',sys.argv[3],sys.argv[3],'--chdir',sys.argv[3],
    '--clearenv']
for name, value in env.items(): command.extend(['--setenv',name,value])
command.extend([sys.argv[1], '--no-env-file', '--config=/dev/null', '--eval', sys.argv[2]])
child = subprocess.Popen(command, env={},pass_fds=tuple(inherited))
code = child.wait()
for fd in descriptors: os.close(fd)
sys.exit(code)
`;
      const sourceRoot = new URL("../scripts/agent-safe", import.meta.url).pathname;
      const child = spawn(pythonTool, ["-I", "-c", launcher, process.execPath, program, root, sourceRoot], {
        env: {}, stdio: ["ignore", "pipe", "pipe"],
      });
      let diagnostic = "";
      child.stderr!.on("data", chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-8192); });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject); child.once("exit", resolve);
      });
      if (code !== 0) throw new Error("Generated FD opacity fixture failed: " + diagnostic);
      expect(code).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("host pipe independently denies disallowed models from a permissive guest", async () => {
    const requests = new PassThrough();
    const responses = new PassThrough();
    let calls = 0;
    const host = servePipeOperations({ input: requests, write: data => { responses.write(data); } }, policy,
      async () => { calls++; return new Response("should not execute"); });
    const guest = createPipeForwarder({ input: responses, write: data => { requests.write(data); } },
      { ...policy, models: ["disallowed-model"] });
    try {
      const response = await guest.forward(request({ body: encode('{"model":"disallowed-model"}') }));
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("Model route refused");
      expect(calls).toBe(0);
    } finally {
      guest.close(); host.close(); requests.destroy(); responses.destroy();
    }
  });

  test("oversized request fails before upstream invocation", async () => {
    let calls = 0;
    await expect(forwardModelRequest(request({ body: new Uint8Array(transportLimits.requestBytes + 1) }), async () => {
      calls++;
      return new Response();
    })).rejects.toThrow("Model transport refused or failed");
    expect(calls).toBe(0);
  });

  test("native JSON and form refresh shapes accepted; login/extra/duplicate fields denied", () => {
    const refresh = request({ operation: "anthropic.refresh", body: encode(JSON.stringify(anthropicRefresh)) });
    expect(validateModelRequest(refresh).url).toBe("https://platform.claude.com/v1/oauth/token");
    const form = new URLSearchParams({ ...anthropicRefresh, client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
    const codex = request({ operation: "codex.refresh", headers: { "content-type": "application/x-www-form-urlencoded" }, body: encode(form.toString()) });
    expect(validateModelRequest(codex).url).toBe("https://auth.openai.com/oauth/token");
    for (const fields of [
      { ...anthropicRefresh, grant_type: "authorization_code" },
      { ...anthropicRefresh, redirect_uri: "https://evil.invalid" },
      { ...anthropicRefresh, client_id: "other" }, { ...anthropicRefresh, refresh_token: "" }, [], null,
    ]) expect(() => validateModelRequest({ ...refresh, body: encode(JSON.stringify(fields)) })).toThrow();
    expect(() => validateModelRequest({ ...codex, body: encode(form + "&refresh_token=duplicate") })).toThrow();
    expect(() => validateModelRequest({ ...refresh, headers: {} })).toThrow();
    expect(() => validateModelRequest({ ...refresh,
      body: encode(JSON.stringify({ ...anthropicRefresh, scope: "user:inference user:profile" })),
    })).not.toThrow();
    expect(() => validateModelRequest({ ...refresh,
      body: encode(JSON.stringify({ ...anthropicRefresh, scope: "arbitrary:scope" })),
    })).toThrow();
  });

  test("streaming tool payloads and refresh results stay byte-exact; no auth injection", async () => {
    const tool = 'event: content_block_start\ndata: {"type":"tool_use","name":"bash","input":{"command":"printf fixture"}}\n\n';
    const toolResult = JSON.stringify({ model: "fixture-model", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "fixture", content: "fixture" }] }] });
    for (const body of [tool, JSON.stringify({ access_token: "fixture-access", refresh_token: "fixture-rotated", expires_in: 3600 })]) {
      let emitted = 0;
      const response = await forwardModelRequest(request({ body: encode(toolResult), headers: { authorization: "Bearer fixture" } }), async (url, init) => {
        expect(url).toBe("https://api.anthropic.com/v1/messages");
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("manual");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture");
        expect(new TextDecoder().decode(init.body as Uint8Array)).toBe(toolResult);
        return new Response(new ReadableStream({ pull(controller) {
          if (emitted === body.length) { controller.close(); return; }
          controller.enqueue(encode(body.slice(emitted, ++emitted)));
        } }), { headers: { "content-type": "text/event-stream", "set-cookie": "must-not-forward" } });
      });
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.text()).toBe(body);
    }
  });

  test("redirect never followed; upstream error text never disclosed", async () => {
    let cancelled = false;
    await expect(forwardModelRequest(request(), async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status: 307, headers: { location: "http://127.0.0.1/private" } }))).rejects.toThrow("Model transport refused or failed");
    expect(cancelled).toBe(true);
    await expect(forwardModelRequest(request(), async () => { throw new Error("fixture credential should not escape"); }))
      .rejects.toThrow(/^Model transport refused or failed$/);
  });

  test("response ceiling cancels upstream", async () => {
    let cancelled = false;
    const response = await forwardModelRequest(request(), async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(transportLimits.responseBytes + 1)); },
      cancel() { cancelled = true; },
    })));
    await expect(response.arrayBuffer()).rejects.toThrow("Model response failed or exceeded limit");
    expect(cancelled).toBe(true);
  });

  test("abort before request never connects; abort during blocked stream cancels upstream", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const response = await forwardModelRequest(request({ signal: controller.signal }), async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    })));
    const reading = response.text();
    controller.abort();
    await expect(reading).rejects.toThrow("Model request aborted");
    expect(cancelled).toBe(true);
    let calls = 0;
    await expect(forwardModelRequest(request({ signal: controller.signal }), async () => { calls++; return new Response(); }))
      .rejects.toThrow("Model transport refused or failed");
    expect(calls).toBe(0);
  });
});
