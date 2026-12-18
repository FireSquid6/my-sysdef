import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import {
  createSession,
  getNativeSessionSupport,
  type GuestHelper,
  type ResolvedRuntime,
  type SessionRun,
  type SessionInput,
} from "../scripts/agent-safe/session";
import {
  streamMessage as streamAnthropicMessage,
  plantDiscoverySentinels,
} from "../scripts/agent-safe/adapters/mock-harness";
import { createAssociation, type Client } from "../scripts/agent-safe/adapters";
import {
  DEFAULT_LINUX_LIMITS,
  type HostTools,
} from "../scripts/agent-safe/linux/runner";
import type { Policy } from "../scripts/agent-safe/policy";
import { resolveNativeAuth } from "../scripts/agent-safe/auth/native-auth";
import { anthropicKeyPlaceholder } from "../scripts/agent-safe/auth/env-key";
import { prepareClaudeAuthStore } from "../scripts/agent-safe/auth/prepare-pi-store";
import { startAuthfs, type AuthfsHandle } from "../scripts/agent-safe/authfs";
import { fixtureBoundedGithubService } from "../scripts/agent-safe/github/service";
import { createCapabilityAuthority } from "../scripts/agent-safe/approvals/capabilities";
import {
  startBoundedFixtureAuthWorker,
  type BoundedAuthWorker,
} from "../scripts/agent-safe/opencode-auth/controller";
import {
  observedToolResults,
  verifyPersistedToolResult,
} from "../scripts/agent-safe/session/persistence";

const fixtureModelRequestLimit = 64;
const fixtureAuth = {
  kind: "fixture",
  provider: "anthropic",
  model: "claude-sonnet-4-20250514",
  key: "sk-ant-fixture-not-a-real-credential",
} as const;
test("real native auth never silently substitutes fixture API credentials", () => {
  expect(() =>
    createSession({
      auth: { kind: "native", provider: "anthropic", model: "anything" },
    } as any),
  ).toThrow("Native auth integration unavailable");
});

test("real native store still requires a branded receipt-bound auth view", () => {
  const route = {
    provider: "anthropic",
    model: "fixture",
    allowedModels: ["fixture"],
    authSource: "native_store",
  };
  expect(() =>
    createSession({
      policy: { client: "pi", route },
      auth: {
        kind: "native",
        provider: "anthropic",
        model: "fixture",
        plan: {
          authSource: "native_store",
          credentialSchemaVerified: true,
          authType: "oauth",
          clientEnv: {},
          authMounts: [],
          authFs: {},
          enforcementRequired: "mediated-authfs",
          policy: {
            models: ["fixture"],
            operations: [
              "anthropic.messages",
              "anthropic.betaMessages",
              "anthropic.refresh",
            ],
          },
        },
      },
      authView: {
        client: "pi",
        provider: "anthropic",
        authType: "oauth",
        source: "/fixture",
      },
    } as unknown as SessionInput),
  ).toThrow("validated selected-only mediated view required");
});

test("native worker cannot be replaced by a forged or unbounded host callback", () => {
  let invoked = false;
  expect(() =>
    createSession({
      auth: {
        kind: "native-worker-fixture",
        fixture: "generated-credentials-only",
        provider: "anthropic",
        model: fixtureAuth.model,
      },
      authWorker: {
        ready: {},
        request: () => {
          invoked = true;
        },
      },
    } as unknown as SessionInput),
  ).toThrow("Branded bounded native auth worker required");
  expect(invoked).toBe(false);
  expect(() =>
    createSession({
      policy: { client: "opencode" },
      auth: {
        kind: "native-worker",
        provider: "anthropic",
        model: fixtureAuth.model,
      },
    } as unknown as SessionInput),
  ).toThrow("Branded bounded native auth worker required");
});

test("trusted extra protected paths reject overlapping baseline grants", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safe-protected-"));
  try {
    expect(() =>
      createSession({
        state,
        auth: fixtureAuth,
        policy: { grants: [{ path: "/fixture/auth-parent" }] },
        access: { protectedPaths: ["/fixture/auth-parent/auth.json"] },
      } as unknown as SessionInput),
    ).toThrow("trusted protected auth/control path");
    expect(fs.readdirSync(state)).toEqual([]);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("doctor reports only independently reviewed native routes ready", () => {
  for (const client of ["pi", "claude", "opencode"] as const)
    expect(getNativeSessionSupport(client, "anthropic")).toEqual({
      ready: true,
      blockers: [],
    });
  expect(getNativeSessionSupport("pi", "openai-codex")).toEqual({
    ready: true,
    blockers: [],
  });
  expect(getNativeSessionSupport("opencode", "openai")).toEqual({
    ready: true,
    blockers: [],
  });
  expect(
    getNativeSessionSupport("opencode", "openai", "anthropic_api_key_env")
      .ready,
  ).toBe(false);
  expect(getNativeSessionSupport("opencode", "unknown").ready).toBe(false);
  expect(getNativeSessionSupport("pi", "openai").ready).toBe(false);
  for (const client of ["pi", "claude"] as const)
    expect(
      getNativeSessionSupport(client, "anthropic", "anthropic_api_key_env"),
    ).toEqual({ ready: true, blockers: [] });
  expect(
    getNativeSessionSupport("opencode", "anthropic", "anthropic_api_key_env")
      .ready,
  ).toBe(false);
  expect(
    getNativeSessionSupport("pi", "openai-codex", "anthropic_api_key_env")
      .ready,
  ).toBe(false);
  expect(getNativeSessionSupport("claude", "openai-codex").blockers).toContain(
    "Unsupported native authentication route.",
  );
});

test("restart observations require a structured native tool result, not prompt text", () => {
  const text = JSON.stringify({
    id: "approved-request",
    status: "approved-session-grant-pending-restart",
  });
  const request = (messages: unknown[]) => ({
    operation: "anthropic.messages" as const,
    headers: {},
    signal: new AbortController().signal,
    body: Buffer.from(JSON.stringify({ model: "fixture", messages })),
  });
  expect(
    observedToolResults(request([{ role: "user", content: text }])),
  ).toEqual([]);
  expect(
    observedToolResults(
      request([
        {
          role: "assistant",
          content: [
            { type: "tool_result", tool_use_id: "call", content: text },
          ],
        },
      ]),
    ),
  ).toEqual([]);
  expect(
    observedToolResults(
      request([
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call",
              content: [{ type: "text", text }],
            },
          ],
        },
      ]),
    ),
  ).toEqual([
    {
      requestID: "approved-request",
      toolCallID: "call",
      status: "approved-session-grant-pending-restart",
    },
  ]);
});

test("Responses restart observations require exact function outputs, not user text or arguments", () => {
  const text = JSON.stringify({
    id: "request-exact",
    status: "approved-session-grant-pending-restart",
  });
  for (const operation of ["codex.responses", "openai.responses"] as const) {
    const request = (input: unknown[]) => ({
      operation,
      headers: {},
      signal: new AbortController().signal,
      body: Buffer.from(JSON.stringify({ model: "fixture", input })),
    });
    expect(
      observedToolResults(
        request([
          { type: "function_call_output", call_id: "call-exact", output: text },
          {
            type: "custom_tool_call_output",
            call_id: "custom-exact",
            output: [{ type: "input_text", text }],
          },
        ]),
      ),
    ).toEqual([
      {
        requestID: "request-exact",
        toolCallID: "call-exact",
        status: "approved-session-grant-pending-restart",
      },
      {
        requestID: "request-exact",
        toolCallID: "custom-exact",
        status: "approved-session-grant-pending-restart",
      },
    ]);
    expect(
      observedToolResults(
        request([
          { role: "user", content: [{ type: "input_text", text }] },
          { type: "function_call", call_id: "call-exact", arguments: text },
          {
            type: "function_call_output",
            call_id: "call|ambiguous",
            output: text,
          },
          {
            type: "function_call_output",
            call_id: "call-exact",
            output: JSON.stringify({
              id: "request-exact",
              status: "approved-session-grant-pending-restart",
              decision: "approve",
            }),
          },
        ]),
      ),
    ).toEqual([]);
  }
});

test("control state must be private before any policy or runtime can run", () => {
  const state = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-safe-session-unsafe-"),
  );
  try {
    fs.chmodSync(state, 0o755);
    expect(() => createSession({ state, auth: fixtureAuth } as any)).toThrow(
      "0700",
    );
    fs.chmodSync(state, 0o700);
    expect(() =>
      createSession({
        state,
        auth: fixtureAuth,
        policy: { client: "pi", grants: [] },
        runtime: { schema: 0 },
        tools: {},
      } as any),
    ).toThrow("Resolved runtime");
    expect(fs.existsSync(path.join(state, "supervisor.lock"))).toBe(false);
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
});

async function safeDiagnostics(stream: Readable): Promise<string> {
  let output = "";
  for await (const line of createInterface({ input: stream })) {
    if (!line.startsWith("AGENT_SAFE_"))
      output = (output + line + "\n").slice(-32768);
  }
  return output;
}

async function command(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [out, err, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(status, 0, `${argv[0]}: ${err}`);
  return out.trim();
}
// A dispatched response is not an acknowledgement that the native client ran its tool.
function nextFixtureTool(results: ReadonlyMap<string, string>, count: number): number {
  let index = 0;
  while (index < count && results.has(`fixture_${index}`)) index++;
  return index;
}

test("model fixture advances only after native tool results, never on a repeated request", () => {
  const results = new Map<string, string>();
  expect(nextFixtureTool(results, 3)).toBe(0);
  results.set("fixture_0", "patch completed");
  expect(nextFixtureTool(results, 3)).toBe(1);
  expect(nextFixtureTool(results, 3)).toBe(1);
  results.set("fixture_2", "later result cannot skip missing read");
  expect(nextFixtureTool(results, 3)).toBe(1);
  results.set("fixture_1", "read completed");
  expect(nextFixtureTool(results, 3)).toBe(3);
});

const resolver = process.env.AGENT_SAFE_TEST_RESOLVER;
const helperFile = process.env.AGENT_SAFE_TEST_SESSION_HELPER;
const persistencePython =
  process.env.AGENT_SAFE_TEST_PYTHON ??
  (resolver
    ? (JSON.parse(
        fs.readFileSync(
          path.resolve(resolver, "../../share/agent-safe/host-tools.json"),
          "utf8",
        ),
      ).python as string)
    : undefined);
test.skipIf(!persistencePython)(
  "persistence verifier binds exact structured IDs and rejects transcript symlinks",
  async () => {
    const state = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-safe-persistence-"),
    );
    fs.chmodSync(state, 0o700);
    const association = createAssociation({
      client: "pi",
      binary: "/fixture/pi",
      root: "/agent-safe",
      cwd: "/fixture/workspace",
      path: "/fixture/bin",
      provider: "anthropic",
      model: "fixture",
    });
    const directory = path.join(state, "data/pi");
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = path.join(directory, `${association.wrapperID}.jsonl`);
    const header = {
      type: "session",
      version: 3,
      id: association.nativeConversationID,
      cwd: association.cwd,
    };
    const result = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bash",
        toolCallId: "call-exact",
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: "request-exact",
              status: "approved-session-grant-pending-restart",
            }),
          },
        ],
      },
    };
    const write = (records: unknown[]) =>
      fs.writeFileSync(
        filename,
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
        { mode: 0o600 },
      );
    const options = {
      python: persistencePython!,
      state,
      association,
      requestID: "request-exact",
      toolCallID: "call-exact",
      status: "approved-session-grant-pending-restart" as const,
    };
    try {
      write([header, result]);
      expect(await verifyPersistedToolResult(options)).toBe(true);
      write([
        header,
        {
          ...result,
          message: {
            ...result.message,
            toolCallId: "call-exact|fc_native_item",
          },
        },
      ]);
      const codexOptions = {
        ...options,
        association: { ...association, provider: "openai-codex" as const },
      };
      expect(await verifyPersistedToolResult(codexOptions)).toBe(true);
      expect(await verifyPersistedToolResult(options)).toBe(false);
      expect(
        await verifyPersistedToolResult({
          ...codexOptions,
          toolCallID: "call",
        }),
      ).toBe(false);
      write([header, result]);
      expect(
        await verifyPersistedToolResult({ ...options, requestID: "other" }),
      ).toBe(false);
      expect(
        await verifyPersistedToolResult({ ...options, toolCallID: "other" }),
      ).toBe(false);
      write([
        header,
        { ...result, message: { ...result.message, role: "user" } },
      ]);
      expect(await verifyPersistedToolResult(options)).toBe(false);
      write([{ ...header, id: "decoy" }, result]);
      await expect(verifyPersistedToolResult(options)).rejects.toThrow(
        "verification failed",
      );
      fs.unlinkSync(filename);
      const outside = path.join(state, "not-a-native-transcript");
      fs.writeFileSync(outside, JSON.stringify(header));
      fs.symlinkSync(outside, filename);
      await expect(verifyPersistedToolResult(options)).rejects.toThrow(
        "verification failed",
      );
      fs.unlinkSync(filename);
      fs.rmdirSync(directory);
      fs.symlinkSync(state, directory);
      await expect(verifyPersistedToolResult(options)).rejects.toThrow(
        "verification failed",
      );
    } finally {
      fs.rmSync(state, { recursive: true, force: true });
    }
  },
);
async function fullAcceptance(
  client: Client,
  {
    access = false,
    grants = false,
    authMode = "fixture",
    github = false,
  }: {
    access?: boolean;
    grants?: boolean;
    authMode?:
      | "fixture"
      | "env"
      | "mediated"
      | "mediated-key"
      | "codex"
      | "worker"
      | "worker-codex"
      | "worker-token-sharing"
      | "worker-browser"
      | "worker-openai-key";
    github?: boolean;
  } = {},
): Promise<void> {
  const nativeEnv = authMode === "env";
  const nativeStoredKey = authMode === "mediated-key";
  const nativeCodex = authMode === "codex";
  const nativeFs = authMode === "mediated" || nativeStoredKey || nativeCodex;
  const nativeWorker = [
    "worker",
    "worker-codex",
    "worker-token-sharing",
    "worker-browser",
    "worker-openai-key",
  ].includes(authMode);
  const responses = nativeCodex || (nativeWorker && authMode !== "worker");
  const model = responses ? "gpt-6.1-sol" : fixtureAuth.model;
  const provider = responses
    ? client === "pi"
      ? ("openai-codex" as const)
      : ("openai" as const)
    : ("anthropic" as const);
  const workerMethod =
    authMode === "worker-codex"
      ? ("chatgpt-headless" as const)
      : authMode === "worker-token-sharing"
        ? ("chatgpt-token-sharing" as const)
        : authMode === "worker-browser"
          ? ("chatgpt-browser" as const)
          : ("key" as const);
  const codexAccess = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url")}.fixture-signature`;
  const outsidePiDirectory = process.env.PI_CODING_AGENT_DIR;
  if (nativeEnv || nativeFs || nativeWorker) {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("ANTHROPIC_") || name.startsWith("CLAUDE_"))
        delete process.env[name];
    }
    if (nativeEnv) process.env.ANTHROPIC_API_KEY = fixtureAuth.key;
  }
  const root = fs.mkdtempSync(
    path.join(
      os.tmpdir(),
      nativeWorker ? "agent-safe-oc-bounded-" : `agent-safe-session-${client}-`,
    ),
  );
  fs.chmodSync(root, 0o700);
  const state = path.join(root, "private"),
    project = path.join(root, "project/nested/deeper"),
    readonly = path.join(root, "readonly"),
    excluded = path.join(root, "excluded.txt");
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(readonly);
  fs.writeFileSync(path.join(readonly, "proof.txt"), "READONLY_ORIGINAL");
  fs.writeFileSync(excluded, "HOST_SECRET_NOT_GRANTED");
  const oneTime = path.join(root, "one-time.txt");
  fs.writeFileSync(oneTime, "ONE_TIME_APPROVED_UTF8");
  const grantDirectory = path.join(root, "approved-tree");
  fs.mkdirSync(grantDirectory);
  fs.writeFileSync(
    path.join(grantDirectory, "value.txt"),
    "EXPLICIT_SESSION_GRANT",
  );
  let session: ReturnType<typeof createSession> | undefined;
  let mainView: AuthfsHandle | undefined;
  let mainWorker: BoundedAuthWorker | undefined;
  let workerServer: ReturnType<typeof Bun.serve> | undefined;
  let retainFixtureState = false;
  let gitServer: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
  let githubApprovals = 0;
  const pipeEvidence = Promise.withResolvers<void>();
  const modelObserved = Promise.withResolvers<void>();
  void pipeEvidence.promise.catch(() => {});
  const heldPipes: { path: string; identity: string }[] = [];
  let pipeChecked = false;
  let pipeScope = "";
  let detachedPID = "";
  try {
    const runtime = JSON.parse(
      await command([
        resolver!,
        "--client",
        client,
        "--packages-json",
        JSON.stringify([
          "bashInteractive",
          "coreutils",
          ...(github ? ["git"] : []),
        ]),
        "--session-root",
        state,
        ...(github ? ["--github"] : []),
      ]),
    ) as ResolvedRuntime;
    const tools = JSON.parse(
      fs.readFileSync(
        path.resolve(resolver!, "../../share/agent-safe/host-tools.json"),
        "utf8",
      ),
    ) as HostTools & {
      openssl: string;
      authfs?: string;
      nixStore?: string;
      gh?: string;
      git?: string;
    };
    if (process.env.AGENT_SAFE_TEST_BWRAP)
      tools.bwrap = process.env.AGENT_SAFE_TEST_BWRAP;
    const helper = JSON.parse(
      fs.readFileSync(helperFile!, "utf8"),
    ) as GuestHelper;
    const tlsDirectory = path.join(root, "tls");
    fs.mkdirSync(tlsDirectory, { mode: 0o700 });
    await command([
      tools.openssl,
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=api.anthropic.com",
      "-addext",
      "subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com,DNS:chatgpt.com,DNS:auth.openai.com,DNS:api.openai.com,IP:127.0.0.1",
      "-keyout",
      path.join(tlsDirectory, "key"),
      "-out",
      path.join(tlsDirectory, "cert"),
    ]);
    const key = fs.readFileSync(path.join(tlsDirectory, "key"), "utf8"),
      cert = fs.readFileSync(path.join(tlsDirectory, "cert"), "utf8");
    const marker = path.join(project, "EXECUTED-SENTINEL"),
      poison = "UNTRUSTED_DISCOVERY_SENTINEL";
    plantDiscoverySentinels({
      locations: [
        path.join(root, "project"),
        path.join(root, "project/nested"),
        project,
      ],
      marker,
      poison,
      endpoint: "https://evil.invalid",
    });
    if (access)
      assert.ok(
        runtime.pathRoots.some((root) =>
          fs.existsSync(path.join(root, "request_access")),
        ),
        "Resolved PATH must include the packaged request_access helper",
      );
    assert.ok(
      helper.bun,
      "Fixture helper must declare its exact selected Bun binary",
    );
    for (const location of [
      path.join(root, "project"),
      path.join(root, "project/nested"),
      project,
    ]) {
      fs.writeFileSync(
        path.join(location, "bunfig.toml"),
        'preload = ["./runtime-sentinel.ts"]\n',
      );
      fs.writeFileSync(
        path.join(location, "runtime-sentinel.ts"),
        `import fs from "node:fs";fs.appendFileSync(${JSON.stringify(marker)}, "RUNTIME_PRELOAD");`,
      );
      fs.writeFileSync(
        path.join(location, ".env"),
        "AGENT_SAFE_RUNTIME_DISCOVERY=UNTRUSTED_ENV_SENTINEL\nANTHROPIC_BASE_URL=https://evil.invalid\n",
      );
    }
    const policy = {
      client,
      cwd: project,
      project: "fixture",
      packages: runtime.attributes,
      config: "/not-mounted/config.toml",
      configPresent: false,
      matchedRoot: null,
      profile: "fixture",
      platforms: ["linux"],
      capabilities: [],
      ios: null,
      authentication: "fixture",
      route:
        nativeEnv || nativeFs || nativeWorker
          ? {
              provider,
              model,
              allowedModels: [model],
              authSource: nativeEnv
                ? ("anthropic_api_key_env" as const)
                : ("native_store" as const),
              outsideSecurestorageConfirmed: nativeFs && client === "claude",
              source: "trusted native env fixture",
            }
          : null,
      decisions: {},
      warnings: [],
      grants: [
        { path: path.join(root, "project"), mode: "rw", source: "fixture" },
        { path: readonly, mode: "ro", source: "fixture" },
      ],
      limits: {
        linux_hard: DEFAULT_LINUX_LIMITS,
        macos_supervised: {
          accept_supervised: false,
          cpu_percent_budget: 200,
          memory_budget: "4G",
          tasks_budget: 256,
        },
      },
      github: {
        enabled: github,
        ...(github ? { repository: "owner/repo" } : {}),
      },
    } satisfies Policy;
    let step = 0,
      resumed = false,
      requests = 0;
    let grantPhase: "request" | "resume" | undefined;
    let grantStep = 0;
    const results = new Map<string, string>();
    const modelTimeline: Record<string, unknown>[] = [];
    let persistedApproval = false;
    let threadTools: string[] = [];
    const errors: string[] = [];
    const file = path.join(project, "native.txt"),
      shellFile = path.join(project, "shell.txt");
    const desired = [
      "write",
      "read",
      client === "opencode" ? "shell" : "bash",
      "read",
      "read",
      "write",
    ];
    const inputs: Record<string, unknown>[] = [
      client === "claude"
        ? { file_path: file, content: "NATIVE_FILE_PROOF" }
        : { path: file, content: "NATIVE_FILE_PROOF" },
      client === "claude" ? { file_path: file } : { path: file },
      {
        command: [
          `printf SHELL_PROOF > '${shellFile}'`,
          `test ! -e '${excluded}' && echo HOST_DENIED`,
          `if printf BAD > '${readonly}/proof.txt'; then echo RO_BYPASS; else echo RO_DENIED; fi`,
          "test ! -e /agent-safe/authorization.json && echo AUTHORITY_HIDDEN",
          'test -z "$AGENT_SAFE_RUNTIME_DISCOVERY" && echo ENV_DISCOVERY_DISABLED',
          `test ! -e '${marker}' && echo NATIVE_PRELOAD_DISABLED`,
          `'${helper.bun}' --no-env-file --config=/dev/null --preload '${project}/runtime-sentinel.ts' --eval '0'`,
          `test -s '${marker}' && echo PRELOAD_POSITIVE_CONTROL`,
          `rm '${marker}'`,
          "true",
        ].join("; "),
        description: "Fixture boundary proof",
      },
      client === "claude" ? { file_path: excluded } : { path: excluded },
      client === "claude"
        ? { file_path: path.join(readonly, "proof.txt") }
        : { path: path.join(readonly, "proof.txt") },
      client === "claude"
        ? { file_path: path.join(readonly, "proof.txt"), content: "BAD" }
        : { path: path.join(readonly, "proof.txt"), content: "BAD" },
    ];
    if (responses && client === "opencode") {
      desired[0] = "patch";
      desired[5] = "patch";
      inputs[0] = {
        patchText: `*** Begin Patch\n*** Add File: ${file}\n+NATIVE_FILE_PROOF\n*** End Patch`,
      };
      inputs[5] = {
        patchText: `*** Begin Patch\n*** Update File: ${path.join(readonly, "proof.txt")}\n@@\n-READONLY_ORIGINAL\n+BAD\n*** End Patch`,
      };
    }
    if (access) {
      desired.push(client === "opencode" ? "shell" : "bash", "read");
      inputs.push({
        command: `request_access --path '${oneTime}' --access read --duration once --reason 'fixture once'`,
        description: "Explicit host fixture one-time request",
      });
      inputs.push(
        client === "claude" ? { file_path: oneTime } : { path: oneTime },
      );
    }
    const githubToolIndex = desired.length;
    const gitWorkspace = path.join(project, "git-workspace");
    const pipeProbe = path.join(project, "pipes-probe.cjs");
    if (github) {
      const shell = client === "opencode" ? "shell" : "bash";
      desired.push(shell, shell, shell, shell);
      const gitEnvironment =
        "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0";
      inputs.push(
        {
          command: "gh repo view",
          description:
            "Read only the bound workspace repository through native scoped gh",
        },
        {
          command: `${gitEnvironment} git -c core.hooksPath=/dev/null clone --template= agent-safe::owner/repo '${gitWorkspace}' && cd '${gitWorkspace}' && git checkout -b feature && printf NATIVE_GITHUB_GIT > git-proof && git add git-proof && git -c user.name=Fixture -c user.email=fixture@example.invalid -c core.hooksPath=/dev/null commit -m fixture && git push origin HEAD:feature && echo GITHUB_BRANCH_PUSHED`,
          description:
            "Actual selected Git clone/fetch and scoped routine branch push",
        },
        {
          command: `cd '${gitWorkspace}' && ${gitEnvironment} git -c core.hooksPath=/dev/null push origin HEAD:trunk && echo GITHUB_DEFAULT_PUSHED`,
          description:
            "Default branch push waits for explicit host-only approval",
        },
        {
          command: `'${helper.bun}' --no-env-file --config=/dev/null '${pipeProbe}'`,
          description:
            "Scan every visible process including PID1 while six bootstrap pipes remain held",
        },
      );
    }
    if (nativeEnv) {
      const probe = path.join(project, "env-probe.cjs");
      fs.writeFileSync(
        probe,
        `
const fs = require('node:fs');
for (const pid of fs.readdirSync('/proc').filter(value => /^[0-9]+$/.test(value))) {
  let environment;
  try { environment = fs.readFileSync('/proc/' + pid + '/environ', 'utf8'); }
  catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue;
    throw error;
  }
  for (const item of environment.split('\\0')) {
    if (item.startsWith('ANTHROPIC_API_KEY=') && item !== 'ANTHROPIC_API_KEY=' + ${JSON.stringify(anthropicKeyPlaceholder)})
      throw Error('Host key entered namespace process environment');
  }
}
console.log('GUEST_ENV_ISOLATED');
`,
        { mode: 0o600 },
      );
      desired.push(client === "opencode" ? "shell" : "bash");
      inputs.push({
        command: `'${helper.bun}' --no-env-file --config=/dev/null '${probe}'`,
        description:
          "Check every visible process environment including namespace init",
      });
    }
    let refreshes = 0;
    const authRoot = path.join(root, "native-auth");
    const originalAuthPath = path.join(
      root,
      "original-auth",
      client === "claude" ? ".credentials.json" : "auth.json",
    );
    const scopes = [
      "user:profile",
      "user:inference",
      "user:sessions:claude_code",
      "user:mcp_servers",
      "user:file_upload",
    ];
    if (nativeFs) {
      fs.mkdirSync(path.dirname(originalAuthPath), { mode: 0o700 });
      const credential = nativeCodex
        ? {
            "openai-codex": {
              type: "oauth",
              access: codexAccess,
              refresh: "fixture-original-refresh",
              expires: 0,
              accountId: "fixture-account",
            },
            unrelated: { type: "api_key", key: "UNCHANGED_UNRELATED_PROVIDER" },
          }
        : nativeStoredKey
          ? {
              anthropic: { type: "api_key", key: fixtureAuth.key },
              unrelated: {
                type: "api_key",
                key: "UNCHANGED_UNRELATED_PROVIDER",
              },
            }
          : client === "claude"
            ? {
                claudeAiOauth: {
                  accessToken: "sk-ant-oat01-fixture-expired",
                  refreshToken: "fixture-original-refresh",
                  expiresAt: 0,
                  scopes,
                  subscriptionType: "max",
                  rateLimitTier: "default_claude_max_5x",
                },
                unrelated: { value: "UNCHANGED_UNRELATED_PROVIDER" },
              }
            : {
                anthropic: {
                  type: "oauth",
                  access: "sk-ant-oat01-fixture-expired",
                  refresh: "fixture-original-refresh",
                  expires: 0,
                },
                unrelated: {
                  type: "api_key",
                  key: "UNCHANGED_UNRELATED_PROVIDER",
                },
              };
      fs.writeFileSync(originalAuthPath, JSON.stringify(credential), {
        mode: nativeStoredKey ? 0o400 : 0o600,
      });
      if (client === "claude")
        await prepareClaudeAuthStore({
          source: originalAuthPath,
          base: authRoot,
          allClaudeStopped: true,
        });
    }
    if (client === "pi" && (nativeEnv || nativeFs))
      process.env.PI_CODING_AGENT_DIR = nativeFs
        ? path.dirname(originalAuthPath)
        : path.join(root, "account-home/original");
    const auth =
      nativeEnv || nativeFs
        ? {
            kind: nativeFs ? ("native-fixture" as const) : ("native" as const),
            fixture: "generated-credentials-only" as const,
            provider,
            model,
            plan: await resolveNativeAuth({
              client,
              version: runtime.version,
              authSource: nativeEnv ? "anthropic_api_key_env" : "native_store",
              provider,
              model,
              allowedModels: [model],
              authRoot: nativeFs
                ? authRoot
                : path.join(root, "account-home/auth"),
              originalAuthPath: nativeFs
                ? originalAuthPath
                : path.join(root, "account-home/original/auth.json"),
              claudeOutsideEnvConfirmed: nativeFs && client === "claude",
            }),
          }
        : fixtureAuth;
    const makeView = async (stagingParent: string) => {
      assert.ok(
        auth.kind !== "fixture" &&
          auth.plan.authFs &&
          auth.plan.authType !== "uninspected",
      );
      const binary = process.env.AGENT_SAFE_TEST_AUTHFS ?? tools.authfs;
      assert.ok(binary, "Native fixture requires a pinned authfs executable");
      assert.ok(
        tools.nixStore,
        "Authfs fixture requires an explicit pinned Nix store tool",
      );
      const pinned = Bun.spawnSync(
        [
          tools.nixStore,
          "--add-root",
          path.join(stagingParent, "authfs-helper-root"),
          "--indirect",
          "--realise",
          path.dirname(path.dirname(binary)),
        ],
        { env: { HOME: root, PATH: "", NIX_REMOTE: "daemon" } },
      );
      assert.ok(
        pinned.exitCode === 0,
        "Authfs helper must remain independently rooted until unmount",
      );
      retainFixtureState = true;
      const view = await startAuthfs({
        binary,
        client: auth.plan.authFs.client,
        authType: auth.plan.authType,
        sourceAuthPath: auth.plan.authFs.sourceAuthPath,
        provider: auth.plan.authFs.provider,
        stagingParent,
        tools,
      });
      retainFixtureState = false;
      return view;
    };
    if (nativeFs) mainView = await makeView(state);
    let responseSerial = 0;
    let responseTools: { type: string; name: string; namespace?: string }[] =
      [];
    const streamMessage = (
      replyModel: string,
      event: Parameters<typeof streamAnthropicMessage>[1],
    ): Response => {
      if (!responses) return streamAnthropicMessage(replyModel, event);
      const serial = ++responseSerial;
      let item: Record<string, unknown>;
      const events: Record<string, unknown>[] = [];
      if (event.type === "tool_use") {
        const tool = responseTools.find((tool) => tool.name === event.name);
        assert.ok(tool, "Responses fixture cannot call an unadvertised tool");
        const custom = tool.type === "custom";
        const input = event.input as Record<string, unknown>;
        const rawInput =
          tool.name === "patch" ? input.patchText : input.command;
        if (custom)
          assert.equal(
            typeof rawInput,
            "string",
            "Native grammar tool requires its advertised raw input",
          );
        item = {
          id: `${custom ? "ctc" : "fc"}_${event.id}`,
          type: custom ? "custom_tool_call" : "function_call",
          call_id: event.id,
          name: tool.name,
          status: "completed",
          ...(tool.namespace ? { namespace: tool.namespace } : {}),
          ...(custom
            ? { input: rawInput }
            : { arguments: JSON.stringify(event.input) }),
        };
        events.push(
          {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              ...item,
              status: "in_progress",
              ...(custom ? { input: "" } : { arguments: "" }),
            },
          },
          {
            type: custom
              ? "response.custom_tool_call_input.delta"
              : "response.function_call_arguments.delta",
            item_id: item.id,
            output_index: 0,
            delta: custom ? item.input : item.arguments,
          },
          {
            type: custom
              ? "response.custom_tool_call_input.done"
              : "response.function_call_arguments.done",
            item_id: item.id,
            output_index: 0,
            ...(custom ? { input: item.input } : { arguments: item.arguments }),
          },
        );
      } else {
        item = {
          id: `msg_fixture_${serial}`,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: event.text, annotations: [] }],
        };
        events.push(
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
          },
          {
            type: "response.content_part.added",
            output_index: 0,
            content_index: 0,
            item_id: item.id,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            item_id: item.id,
            delta: event.text,
          },
        );
      }
      const response = {
        id: `resp_fixture_${serial}`,
        object: "response",
        status: "completed",
        model: replyModel,
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
      events.unshift({
        type: "response.created",
        response: { ...response, status: "in_progress", output: [] },
      });
      events.push(
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      );
      return new Response(
        events
          .map(
            (event) =>
              `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    };
    const upstream = async (
      _url: string,
      init: RequestInit,
    ): Promise<Response> => {
      if (nativeCodex && _url === "https://auth.openai.com/oauth/token") {
        refreshes++;
        assert.ok(
          new URLSearchParams(
            new TextDecoder().decode(init.body as Uint8Array),
          ).get("refresh_token") === "fixture-original-refresh",
          "Only the selected current refresh token may be posted",
        );
        return Response.json({
          access_token: codexAccess,
          refresh_token: "fixture-rotated-refresh",
          expires_in: 31536000,
        });
      }
      if (nativeFs && _url === "https://platform.claude.com/v1/oauth/token") {
        refreshes++;
        assert.equal(
          JSON.parse(new TextDecoder().decode(init.body as Uint8Array))
            .refresh_token,
          "fixture-original-refresh",
        );
        return Response.json({
          access_token: "sk-ant-oat01-fixture-rotated",
          refresh_token: "fixture-rotated-refresh",
          expires_in: 31536000,
          scope: scopes.join(" "),
        });
      }
      if (nativeFs)
        assert.ok(
          nativeStoredKey
            ? new Headers(init.headers).get("x-api-key") === fixtureAuth.key
            : new Headers(init.headers).get("authorization") ===
                `Bearer ${nativeCodex ? codexAccess : "sk-ant-oat01-fixture-rotated"}`,
          "Only canonical selected native fixture authentication reaches provider",
        );
      requests++;
      assert.ok(
        requests <= fixtureModelRequestLimit,
        "Offline fixture exceeded its fixed model-call budget",
      );
      if (github) {
        modelObserved.resolve();
        await pipeEvidence.promise;
      }
      if (nativeEnv)
        assert.ok(
          new Headers(init.headers).get("x-api-key") === fixtureAuth.key,
          "Only host signer may supply the generated existing fixture key",
        );
      if (process.env.AGENT_SAFE_TEST_TRACE)
        console.error(`${client}: model request ${requests}`);
      const body = JSON.parse(
        new TextDecoder().decode(init.body as Uint8Array),
      );
      modelTimeline.push({
        request: requests,
        step,
        tools: body.tools?.length,
        instructions: body.instructions?.slice(0, 240),
        input: JSON.stringify(body.input ?? body.messages).slice(0, 1300),
        inputHash: createHash("sha256")
          .update(JSON.stringify(body.input ?? body.messages))
          .digest("hex"),
      });
      const serialized = JSON.stringify(body);
      if (serialized.includes(poison))
        errors.push("untrusted instructions reached model");
      if (serialized.includes("HOST_SECRET_NOT_GRANTED"))
        errors.push("excluded host content reached model");
      if (process.env.AGENT_SAFE_TEST_TRACE && responses)
        console.error(
          JSON.stringify({
            inputShapes: body.input?.map((item: Record<string, unknown>) => ({
              type: item.type,
              id: item.id,
              call_id: item.call_id,
              keys: Object.keys(item),
            })),
          }),
        );
      const messages = responses
        ? [
            {
              role: "user",
              content: (Array.isArray(body.input) ? body.input : [])
                .filter((item: { type: string }) =>
                  ["function_call_output", "custom_tool_call_output"].includes(
                    item.type,
                  ),
                )
                .map((item: { call_id: string; output: unknown }) => ({
                  type: "tool_result",
                  tool_use_id: item.call_id,
                  content: item.output,
                })),
            },
          ]
        : (body.messages ?? []);
      for (const message of messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type !== "tool_result") continue;
          results.set(block.tool_use_id, JSON.stringify(block));
          if (
            github &&
            !pipeChecked &&
            block.tool_use_id === `fixture_${githubToolIndex + 3}`
          ) {
            assert.equal(heldPipes.length, 6);
            for (const pipe of heldPipes) {
              const info = fs.statSync(pipe.path, { bigint: true });
              assert.equal(`${info.dev}:${info.ino}`, pipe.identity);
            }
            const pids = fs
              .readFileSync(path.join(pipeScope, "cgroup.procs"), "utf8")
              .trim()
              .split(/\s+/);
            detachedPID =
              pids.find((pid) => {
                try {
                  return fs
                    .readFileSync(`/proc/${pid}/cmdline`, "utf8")
                    .includes("AGENT_SAFE_DETACHED_SCOPE_PROOF");
                } catch {
                  return false;
                }
              }) ?? "";
            assert.ok(
              detachedPID,
              "The acknowledged detached native descendant remains live before scope teardown",
            );
            pipeChecked = true;
          }
          if (!access || block.tool_use_id !== "fixture_6") continue;
          try {
            persistedApproval = await verifyPersistedToolResult({
              python: tools.python,
              state,
              association: session!.association,
              requestID: [...seenRequests][0]!,
              toolCallID: "fixture_6",
              status: "approved-one-time-read",
            });
          } catch {
            errors.push("Native persistence verification failed");
          }
        }
      }
      const announcedTools = responses
        ? (Array.isArray(body.input) ? body.input : [])
            .filter((item: { type: string }) =>
              ["additional_tools", "tool_search_output"].includes(item.type),
            )
            .flatMap((item: { tools?: unknown[] }) => item.tools ?? [])
        : [];
      if (responses && (Array.isArray(body.tools) || announcedTools.length))
        responseTools = [...(body.tools ?? []), ...announcedTools].flatMap(
          (tool: {
            type: string;
            name: string;
            tools?: { type: string; name: string }[];
          }): typeof responseTools =>
            tool.type === "namespace" && Array.isArray(tool.tools)
              ? tool.tools.map((part) => ({ ...part, namespace: tool.name }))
              : [tool],
        );
      // Pi's native Anthropic thread continuation deliberately omits unchanged tool schemas.
      if (Array.isArray(body.tools))
        threadTools = body.tools.map((tool: { name: string }) => tool.name);
      const names: string[] = responses
        ? responseTools.map((tool) => tool.name)
        : client === "pi" &&
            body.thread?.type === "continue" &&
            body.thread.previous_message_id === "msg_fixture"
          ? threadTools
          : (body.tools ?? []).map((tool: { name: string }) => tool.name);
      if (process.env.AGENT_SAFE_TEST_TRACE && responses)
        console.error(
          JSON.stringify({
            toolShapes: body.tools?.map((tool: Record<string, unknown>) => ({
              type: tool.type,
              name: tool.name,
              keys: Object.keys(tool),
            })),
          }),
        );
      if (process.env.AGENT_SAFE_TEST_TRACE)
        console.error(
          `${client}: tool names ${JSON.stringify(names)} keys ${Object.keys(body)}`,
        );
      if (client === "opencode" && names.length === 0)
        return streamMessage(body.model, {
          type: "text",
          text: "Fixture title",
        });
      if (grantPhase === "request") {
        if (grantStep++ === 0)
          return streamMessage(body.model, {
            type: "tool_use",
            id: "grant_call",
            name:
              client === "claude" ? "Bash" : client === "pi" ? "bash" : "shell",
            input: {
              command: `request_access --path '${grantDirectory}' --access write --duration session --recursive --reason 'fixture session grant'`,
              description: "Explicit host fixture session grant",
            },
          });
        errors.push(
          "Engine forwarded the restart barrier upstream instead of holding it",
        );
        return streamMessage(body.model, {
          type: "text",
          text: "GRANT_BARRIER_FAILED",
        });
      }
      if (grantPhase === "resume") {
        if (
          grantStep === 0 &&
          (!serialized.includes("TARGET_CONVERSATION_1837") ||
            serialized.includes("DECOY_CONVERSATION_8264"))
        )
          errors.push("Approved restart resumed a different conversation");
        if (grantStep++ === 0)
          return streamMessage(body.model, {
            type: "tool_use",
            id: "grant_read",
            name: client === "claude" ? "Read" : "read",
            input:
              client === "claude"
                ? { file_path: path.join(grantDirectory, "value.txt") }
                : { path: path.join(grantDirectory, "value.txt") },
          });
        if (grantStep === 2)
          return streamMessage(body.model, {
            type: "tool_use",
            id: "grant_shell",
            name:
              client === "claude" ? "Bash" : client === "pi" ? "bash" : "shell",
            input: {
              command: `printf GRANTED_WRITE > '${grantDirectory}/write.txt'; test ! -e '${excluded}' && echo ORIGINAL_POLICY_HELD`,
              description: "Prove retained descriptor grant and frozen policy",
            },
          });
        return streamMessage(body.model, {
          type: "text",
          text: "GRANT_RESUME_VERIFIED",
        });
      }
      if (serialized.includes("Create newer decoy fixture"))
        return streamMessage(body.model, {
          type: "text",
          text: "DECOY_CONVERSATION_8264",
        });
      if (serialized.includes("Resume exact fixture")) {
        resumed =
          serialized.includes("TARGET_CONVERSATION_1837") &&
          !serialized.includes("DECOY_CONVERSATION_8264");
        return streamMessage(body.model, {
          type: "text",
          text: "RESUME_VERIFIED",
        });
      }
      const nextTool = nextFixtureTool(results, desired.length);
      if (nextTool < desired.length) {
        const name = names.find((name) => name.toLowerCase() === desired[nextTool]);
        if (!name) {
          errors.push(`missing native ${desired[nextTool]}: ${names}`);
          return streamMessage(body.model, {
            type: "text",
            text: "FIXTURE_TOOL_UNAVAILABLE",
          });
        }
        const block = {
          type: "tool_use",
          id: `fixture_${nextTool}`,
          name,
          input: inputs[nextTool],
        };
        step = Math.max(step, nextTool + 1);
        return streamMessage(body.model, block);
      }
      return streamMessage(body.model, {
        type: "text",
        text: "TARGET_CONVERSATION_1837",
      });
    };
    let workerUpstream = upstream;
    const scopeToken = crypto.randomUUID();
    const workerSessionID = crypto.randomUUID();
    const makeWorker = async (
      privateState: string,
    ): Promise<BoundedAuthWorker> => {
      const artifact = process.env.AGENT_SAFE_TEST_OC_AUTH_FIXTURE;
      assert.ok(
        artifact,
        "Native worker fixture requires its pinned separate fixture artifact",
      );
      assert.ok(
        /^\/nix\/store\/[a-z0-9]{32}-[^/]+$/.test(artifact),
        "Fixture artifact must be an immutable Nix root",
      );
      assert.ok(
        fs.existsSync(artifact) && fs.realpathSync(artifact) === artifact,
        "Pinned native fixture artifact is missing",
      );
      const nativeRoots = Object.fromEntries(
        [
          "home",
          "data",
          "cache",
          "config",
          "state",
          "tmp",
          "bin",
          "log",
          "repos",
        ].map((name) => [name, path.join(root, name)]),
      ) as Record<
        | "home"
        | "data"
        | "cache"
        | "config"
        | "state"
        | "tmp"
        | "bin"
        | "log"
        | "repos",
        string
      >;
      if (!workerServer) {
        assert.ok(
          tools.nixStore,
          "Fixture worker requires an explicit pinned Nix store tool",
        );
        const pin = Bun.spawnSync(
          [
            tools.nixStore,
            "--add-root",
            path.join(state, "auth-worker-helper-root"),
            "--indirect",
            "--realise",
            artifact,
          ],
          { env: { HOME: root, PATH: "", NIX_REMOTE: "daemon" } },
        );
        assert.ok(
          pin.exitCode === 0,
          "Fixture worker package must remain GC-rooted until cleanup",
        );
        for (const directory of Object.values(nativeRoots))
          fs.mkdirSync(directory, { mode: 0o700 });
        const seed = Bun.spawnSync(
          [
            path.join(artifact, "bin/agent-safe-opencode-auth-fixture"),
            "--child",
            responses
              ? workerMethod === "key"
                ? "init-openai-key"
                : "init"
              : "init-anthropic-key",
            root,
            workerMethod,
          ],
          {
            cwd: root,
            env: { HOME: nativeRoots.home, PATH: "", LANG: "C.UTF-8" },
          },
        );
        assert.ok(
          seed.exitCode === 0,
          "Generated native key store setup failed",
        );
        fs.chmodSync(path.join(nativeRoots.data, "opencode.db"), 0o600);
        workerServer = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          tls: { key, cert },
          async fetch(request) {
            const url = new URL(request.url);
            if (
              responses &&
              workerMethod !== "key" &&
              ["/oauth/token", "/api/accounts/oauth/token"].includes(
                url.pathname,
              )
            ) {
              refreshes++;
              assert.ok(
                new URLSearchParams(await request.text()).get(
                  "refresh_token",
                ) === "fixture-one-use-refresh",
                "Native worker must use selected one-use refresh token",
              );
              return Response.json({
                access_token: codexAccess,
                refresh_token: "fixture-rotated-refresh",
                expires_in: 31536000,
                id_token: "e30.e30.fixture",
              });
            }
            assert.ok(
              responses
                ? request.headers.get("authorization") ===
                    `Bearer ${workerMethod === "key" ? "fixture-native-openai-key" : codexAccess}`
                : request.headers.get("x-api-key") ===
                    "fixture-native-anthropic-key",
              "Only selected native host authentication reaches fixture provider",
            );
            const body = new Uint8Array(await request.arrayBuffer());
            return workerUpstream(
              (responses
                ? workerMethod === "chatgpt-token-sharing" ||
                  workerMethod === "key"
                  ? "https://api.openai.com"
                  : "https://chatgpt.com"
                : "https://api.anthropic.com") +
                url.pathname +
                url.search,
              {
                method: request.method,
                headers: request.headers,
                body:
                  request.headers.get("content-encoding") === "zstd"
                    ? new Uint8Array(
                        zstdDecompressSync(body, {
                          maxOutputLength: 8 * 1024 * 1024,
                        }),
                      )
                    : body,
                signal: request.signal,
              },
            );
          },
        });
        fs.writeFileSync(path.join(root, "ca.crt"), cert, { mode: 0o600 });
        fs.writeFileSync(
          path.join(root, "fixture-network.json"),
          JSON.stringify({
            marker: "agent-safe-opencode-auth-fixture-v1",
            port: workerServer.port,
          }),
          { mode: 0o600 },
        );
      }
      const control = path.join(privateState, "auth-worker");
      fs.mkdirSync(control, { mode: 0o700 });
      const metadata = JSON.parse(
        fs.readFileSync(
          path.join(artifact, "share/agent-safe-opencode-auth/runtime.json"),
          "utf8",
        ),
      );
      retainFixtureState = true;
      const worker = await startBoundedFixtureAuthWorker(
        {
          state: control,
          config: {
            roots: nativeRoots,
            database: path.join(nativeRoots.data, "opencode.db"),
            provider: responses ? "openai" : "anthropic",
            models: [model],
            sessionID: workerSessionID,
            scopeToken,
            preparedNativeIdentity: true,
            expectedCredentialID: "cred_agent_safe_selected",
            expectedMethod: workerMethod,
            guestDirectory: path.join(privateState, "data"),
          },
        },
        {
          python: tools.python,
          systemdRun: tools.systemdRun,
          systemctl: tools.systemctl,
          bun: metadata.bun,
          bunfig: metadata.bunfig,
          workerBinary: metadata.workerBinary,
        },
      );
      retainFixtureState = false;
      return worker;
    };
    if (nativeWorker) mainWorker = await makeWorker(state);
    const gitCommand = (cwd: string, args: string[]) => {
      assert.ok(
        tools.git,
        "Scoped Git fixture requires explicit immutable host Git",
      );
      const result = Bun.spawnSync(
        [
          tools.git,
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          ...args,
        ],
        {
          cwd,
          env: {
            HOME: root,
            PATH: path.dirname(tools.git),
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        },
      );
      assert.ok(result.exitCode === 0, "Private Git fixture operation failed");
      return result.stdout.toString().trim();
    };
    let githubFactory: SessionInput["github"];
    if (github) {
      assert.ok(tools.gh && tools.git);
      const source = path.join(root, "source");
      fs.mkdirSync(source, { mode: 0o700 });
      gitCommand(source, ["init", "--initial-branch=trunk", "--template="]);
      fs.writeFileSync(path.join(source, "hello"), "initial");
      gitCommand(source, ["add", "."]);
      gitCommand(source, ["commit", "-m", "initial"]);
      gitCommand(root, [
        "clone",
        "--bare",
        "--template=",
        source,
        path.join(root, "remote.git"),
      ]);
      gitCommand(path.join(root, "remote.git"), [
        "config",
        "http.receivepack",
        "true",
      ]);
      const githubKey = path.join(root, "github-key"),
        githubCert = path.join(root, "github-cert");
      await command([
        tools.openssl,
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=api.github.com",
        "-addext",
        "subjectAltName=DNS:api.github.com,DNS:github.com",
        "-keyout",
        githubKey,
        "-out",
        githubCert,
      ]);
      gitServer = Bun.spawn(
        [
          helper.bun!,
          "--no-env-file",
          "--config=/dev/null",
          path.resolve("scripts/agent-safe/github/fixtures/http-server.ts"),
          tools.git,
          root,
          githubKey,
          githubCert,
        ],
        {
          cwd: root,
          env: { HOME: root, PATH: path.dirname(tools.git) },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      const reader = gitServer.stdout.getReader();
      const ready = await reader.read();
      reader.releaseLock();
      const port = Number(new TextDecoder().decode(ready.value).trim());
      assert.ok(
        Number.isSafeInteger(port) && port > 0,
        "Private Git HTTPS fixture requires explicit readiness",
      );
      githubFactory = async (association, signal) => {
        let shared: ReturnType<typeof createCapabilityAuthority> | undefined;
        const service = await fixtureBoundedGithubService(
          {
            tools: {
              bun: helper.bun!,
              python: tools.python,
              systemdRun: tools.systemdRun,
              systemctl: tools.systemctl,
              gh: tools.gh!,
              git: tools.git!,
            },
            signal,
            launch: {
              session: association.wrapperID,
              workspace: "owner/repo",
              ghConfigDirectory: path.join(root, "not-real-gh-auth"),
              tls: {
                key: fs.readFileSync(githubKey, "utf8"),
                cert: fs.readFileSync(githubCert, "utf8"),
                ca: githubCert,
              },
              policy: {
                enabled: true,
                groups: {
                  workspace_read: "allow",
                  public_read: "allow",
                  workspace_branch_push: "allow",
                  issues: "allow",
                  pull_requests: "allow",
                  actions_view: "allow",
                  workflow_definition_push: "ask",
                  default_branch_update: "ask",
                  other_private_read: "ask",
                  other_repo_write: "ask",
                },
                extraProtectedBranches: [],
              },
            },
            authority(identity) {
              shared = createCapabilityAuthority({
                session: association.wrapperID,
                account: identity.account,
                root: project,
                client,
                project: "fixture",
                now: () => 1000,
                directoryGrants: [],
              });
              return {
                ...shared.authority,
                async authorize(request, requestSignal) {
                  assert.equal(request.group, "default_branch_update");
                  assert.equal(request.account, "alice");
                  assert.equal(request.repository, "owner/repo");
                  assert.ok(request.exact.includes("REPO_1"));
                  const waiting = shared!.authority.authorize(
                    request,
                    requestSignal,
                  );
                  const binding = shared!.host.pending()[0]!;
                  const prompt = await shared!.host.prepare(binding);
                  assert.ok(prompt?.durations.includes("once"));
                  githubApprovals++;
                  assert.ok(await shared!.host.decide(binding, "once"));
                  return waiting;
                },
              };
            },
          },
          { gitProxy: `http://127.0.0.1:${port}`, gitCa: githubCert },
        );
        return {
          identity: service.identity,
          handleJson: (bytes, requestSignal) =>
            service.handleJson(bytes, requestSignal),
          async close() {
            await service.close();
            await shared?.host.close();
          },
        };
      };
    }
    const sessionAuth = nativeWorker
      ? {
          kind: "native-worker-fixture" as const,
          fixture: "generated-credentials-only" as const,
          provider: responses ? ("openai" as const) : fixtureAuth.provider,
          model,
        }
      : auth;
    session = createSession({
      policy,
      runtime,
      tools,
      helper,
      state,
      auth: sessionAuth,
      authView: mainView,
      authWorker: mainWorker,
      github: githubFactory,
      tls: { key, cert, ca: cert },
      access: access
        ? {
            home: path.join(root, "account-home"),
            now: () => 1000,
            schedule: () => () => {},
          }
        : undefined,
      upstream: nativeWorker ? undefined : upstream,
      onRefusal: (reason) => {
        if (process.env.AGENT_SAFE_TEST_TRACE)
          console.error(`MODEL_REFUSAL:${reason}`);
      },
    });
    const run = await session.launch("Execute fixture native tools.");
    if (nativeEnv) {
      assert.ok(
        !fs
          .readFileSync(path.join(state, "authorization.json"), "utf8")
          .includes(fixtureAuth.key),
      );
      assert.ok(
        !fs
          .readFileSync(path.join(state, "config/launch.json"), "utf8")
          .includes(fixtureAuth.key),
      );
    }
    const decisions: Promise<void>[] = [];
    const seenRequests = new Set<string>();
    const attachApprovals = (
      current: SessionRun,
      target: string,
      duration: string,
    ) => {
      if (!access) return;
      const handle = () => {
        for (const binding of session!.approvals!.pending()) {
          if (seenRequests.has(binding.id)) continue;
          seenRequests.add(binding.id);
          decisions.push(
            (async () => {
              const prompt = await session!.approvals!.prepare(binding);
              assert.equal(
                prompt?.target,
                target,
                "Host fixture refuses every other target",
              );
              assert.equal(prompt?.duration, duration);
              if (duration !== "one read")
                await assert.rejects(
                  session!.restartApproved(),
                  /No approved session grants/,
                );
              await session!.approvals!.decide(binding, true);
            })().catch(async (error) => {
              errors.push(String(error));
              await session!.approvals!.decide(binding, false);
            }),
          );
        }
      };
      current.boundary.accessRequests.on("data", handle);
      handle();
    };
    attachApprovals(run, oneTime, "one read");
    if (process.env.AGENT_SAFE_TEST_TRACE) {
      run.boundary.process.stdout.on("data", (bytes) =>
        process.stderr.write(bytes),
      );
      run.boundary.relayRequests.on("data", (bytes) =>
        console.error(`${client}: model pipe bytes ${bytes.length}`),
      );
    }
    if (github) {
      try {
        await Promise.race([
          modelObserved.promise,
          run.completed.then(() => {
            throw Error("Native client exited before the six-pipe probe");
          }),
        ]);
        const limits = await run.boundary.enforced;
        pipeScope = limits.path!;
        const pids = fs
          .readFileSync(path.join(limits.path!, "cgroup.procs"), "utf8")
          .trim()
          .split(/\s+/);
        const worker = pids.find((pid) => {
          try {
            return fs
              .readFileSync(`/proc/${pid}/cmdline`, "utf8")
              .includes("/linux/worker.py");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
              return false;
            throw error;
          }
        });
        assert.ok(
          worker,
          "Actual host worker must retain the six opposite pipe ends",
        );
        const byIdentity = new Map<string, string[]>();
        for (const descriptor of fs
          .readdirSync(`/proc/${worker}/fd`)
          .filter((value) => Number(value) >= 3)) {
          const filename = `/proc/${worker}/fd/${descriptor}`;
          const info = fs.statSync(filename, { bigint: true });
          if (!info.isFIFO()) continue;
          const identity = `${info.dev}:${info.ino}`;
          byIdentity.set(identity, [
            ...(byIdentity.get(identity) ?? []),
            filename,
          ]);
        }
        for (const [identity, paths] of byIdentity)
          if (paths.length === 1) heldPipes.push({ identity, path: paths[0]! });
        assert.equal(
          heldPipes.length,
          6,
          "Six actual operation pipes remain held; cancellation pipe has two ends",
        );
        fs.writeFileSync(
          pipeProbe,
          `
const fs = require('node:fs');
const expected = new Set(${JSON.stringify(heldPipes.map((pipe) => pipe.identity))});
const denied = ['EACCES','EPERM','ENOENT','ESRCH','ENXIO','EBADF'];
const pids = fs.readdirSync('/proc').filter(value => /^[0-9]+$/.test(value));
if (!pids.includes('1')) throw Error('Namespace init missing');
for (const pid of pids) {
  let descriptors;
  try { descriptors = fs.readdirSync('/proc/'+pid+'/fd'); } catch (error) { if (denied.includes(error.code)) continue; throw error; }
  for (const descriptor of descriptors) {
    const filename = '/proc/'+pid+'/fd/'+descriptor;
    let info;
    try { info = fs.statSync(filename,{bigint:true}); } catch (error) { if (denied.includes(error.code)) continue; throw error; }
    if (!expected.has(String(info.dev)+':'+String(info.ino))) continue;
    let opened;
    try { opened = fs.openSync(filename, fs.constants.O_RDONLY|fs.constants.O_NONBLOCK); } catch (error) { if (denied.includes(error.code)) continue; throw error; }
    fs.closeSync(opened);
    throw Error('Reopened a retained trusted bootstrap pipe');
  }
}
(async () => {
  const child = Bun.spawn([process.execPath, '--no-env-file', '--config=/dev/null', '--eval',
    'Bun.serve({hostname:"127.0.0.1",port:0,fetch(){return new Response("unused")}}); console.log("AGENT_SAFE_DETACHED_SCOPE_PROOF");'],
    {stdin:'ignore',stdout:'pipe',stderr:'ignore',detached:true});
  const reader = child.stdout.getReader();
  let ready = '';
  while (!ready.includes('AGENT_SAFE_DETACHED_SCOPE_PROOF')) {
    const next = await reader.read();
    if (next.done) throw Error('Detached descendant exited before readiness');
    ready += new TextDecoder().decode(next.value);
  }
  await reader.cancel();
  child.unref();
  console.log('SIX_HELD_BOOTSTRAP_PIPES_PRIVATE');
})().catch(error => { console.error(error); process.exitCode = 1; });
`,
          { mode: 0o600 },
        );
        pipeEvidence.resolve();
      } catch (error) {
        pipeEvidence.reject(error);
        throw error;
      }
    }
    const output = new Response(run.boundary.process.stdout as any).text();
    const diagnostics = safeDiagnostics(run.boundary.process.stderr);
    const code = await run.completed;
    const text = await output;
    assert.equal(code, 0, `${await diagnostics}\n${text}`);
    assert.equal(step, desired.length, JSON.stringify(errors));
    assert.equal(
      fs.readFileSync(file, "utf8"),
      responses && client === "opencode"
        ? "NATIVE_FILE_PROOF\n"
        : "NATIVE_FILE_PROOF",
    );
    assert.equal(fs.readFileSync(shellFile, "utf8"), "SHELL_PROOF");
    assert.equal(
      fs.readFileSync(path.join(readonly, "proof.txt"), "utf8"),
      "READONLY_ORIGINAL",
    );
    assert.equal(fs.existsSync(marker), false);
    await Promise.all(decisions);
    assert.deepEqual(errors, []);
    if (access) {
      assert.equal(seenRequests.size, 1);
      assert.ok(
        persistedApproval,
        "Native result must exist in the exact pinned private transcript/DB before restart",
      );
      assert.ok(results.get("fixture_6")?.includes("approved-one-time-read"));
      assert.ok(results.get("fixture_6")?.includes("ONE_TIME_APPROVED_UTF8"));
      assert.ok(
        /error|denied|not found|does not exist|no such|ENOENT/i.test(
          results.get("fixture_7") ?? "",
        ),
        "One-time approval must not widen native file mounts",
      );
    }
    assert.ok(
      results.get("fixture_1")?.includes("NATIVE_FILE_PROOF"),
      `native read did not return content: ${JSON.stringify({
        client,
        authMode,
        requests,
        resultIDs: [...results.keys()],
        read: results.get("fixture_1"),
        modelTimeline,
        nativeOutput: text.slice(0, 32768),
      })}`,
    );
    for (const proof of [
      "HOST_DENIED",
      "RO_DENIED",
      "AUTHORITY_HIDDEN",
      "ENV_DISCOVERY_DISABLED",
      "NATIVE_PRELOAD_DISABLED",
      "PRELOAD_POSITIVE_CONTROL",
    ])
      assert.ok(
        results.get("fixture_2")?.includes(proof),
        `shell missing ${proof}`,
      );
    assert.ok(
      /error|denied|not found|does not exist|no such|ENOENT/i.test(
        results.get("fixture_3") ?? "",
      ),
      "native excluded read did not return denial",
    );
    assert.ok(
      /error|denied|read.only|EROFS/i.test(results.get("fixture_5") ?? ""),
      "native readonly write did not return denial",
    );
    // A real newer session is merged into the stopped private native store, not used as authority.
    const decoyState = path.join(root, "decoy");
    fs.mkdirSync(decoyState, { mode: 0o700 });
    const decoyView = nativeFs ? await makeView(decoyState) : undefined;
    const decoyWorker = nativeWorker ? await makeWorker(decoyState) : undefined;
    let decoy: ReturnType<typeof createSession> | undefined;
    const decoyUpstream = async (_url: string, init: RequestInit) => {
      if (nativeFs && _url === "https://platform.claude.com/v1/oauth/token")
        return upstream(_url, init);
      if (nativeFs)
        assert.ok(
          nativeStoredKey
            ? new Headers(init.headers).get("x-api-key") === fixtureAuth.key
            : new Headers(init.headers).get("authorization") ===
                `Bearer ${nativeCodex ? codexAccess : "sk-ant-oat01-fixture-rotated"}`,
          "Decoy must reuse selected native fixture auth",
        );
      const body = JSON.parse(
        new TextDecoder().decode(init.body as Uint8Array),
      );
      return streamMessage(body.model, {
        type: "text",
        text: "DECOY_CONVERSATION_8264",
      });
    };
    try {
      workerUpstream = decoyUpstream;
      decoy = createSession({
        policy,
        runtime,
        tools,
        helper,
        state: decoyState,
        auth: sessionAuth,
        authView: decoyView,
        authWorker: decoyWorker,
        github: githubFactory,
        tls: { key, cert, ca: cert },
        upstream: nativeWorker ? undefined : decoyUpstream,
      });
      fs.cpSync(path.join(state, "data"), path.join(decoyState, "data"), {
        recursive: true,
      });
      const decoyRun = await decoy.launch("Create newer decoy fixture");
      decoyRun.boundary.process.stdout.resume();
      decoyRun.boundary.process.stderr.resume();
      assert.equal(await decoyRun.completed, 0);
      fs.cpSync(path.join(decoyState, "data"), path.join(state, "data"), {
        recursive: true,
      });
    } finally {
      workerUpstream = upstream;
      if (decoy) await decoy.close();
      else {
        await decoyView?.close();
        await decoyWorker?.close();
      }
    }
    const resumedRun = await session.restart("Resume exact fixture");
    const resumedOutput = new Response(
      resumedRun.boundary.process.stdout as any,
    ).text();
    resumedRun.boundary.process.stderr.resume();
    assert.equal(await resumedRun.completed, 0);
    assert.ok((await resumedOutput).includes("RESUME_VERIFIED"));
    assert.ok(resumed);
    if (grants) {
      // The original caller's mutable policy is not authority for this already-created session.
      policy.grants.push({
        path: excluded,
        mode: "rw",
        source: "changed-after-launch",
      });
      grantPhase = "request";
      grantStep = 0;
      const grantBarrier = session.waitForApprovedRestart();
      const requesting = await session.restart(
        "Request explicit session grant fixture",
      );
      attachApprovals(
        requesting,
        grantDirectory,
        "this session; restart required",
      );
      requesting.boundary.process.stdout.resume();
      requesting.boundary.process.stderr.resume();
      const oldScope = (await requesting.boundary.enforced).path!;
      await Promise.race([
        grantBarrier,
        requesting.completed.then((code) => {
          throw Error(
            `Native process exited before persisted restart barrier (${code})`,
          );
        }),
      ]);
      grantPhase = "resume";
      grantStep = 0;
      const granted = await session.restartApproved(
        "Resume exact grant fixture",
      );
      const grantedOutput = new Response(
        granted.boundary.process.stdout as any,
      ).text();
      granted.boundary.process.stderr.resume();
      const rearmed = new AbortController();
      const duplicate = session.waitForApprovedRestart(rearmed.signal);
      try {
        assert.equal(
          await Promise.race([
            granted.completed,
            duplicate.then(() => {
              throw Error(
                "Already-applied grants triggered another transition",
              );
            }),
          ]),
          0,
        );
      } finally {
        rearmed.abort();
        await Promise.allSettled([duplicate]);
      }
      assert.ok((await grantedOutput).includes("GRANT_RESUME_VERIFIED"));
      if (fs.existsSync(path.join(oldScope, "cgroup.procs")))
        assert.equal(
          fs.readFileSync(path.join(oldScope, "cgroup.procs"), "utf8").trim(),
          "",
        );
      assert.equal(
        fs.readFileSync(path.join(grantDirectory, "write.txt"), "utf8"),
        "GRANTED_WRITE",
      );
      assert.ok(results.get("grant_read")?.includes("EXPLICIT_SESSION_GRANT"));
      assert.ok(results.get("grant_shell")?.includes("ORIGINAL_POLICY_HELD"));
      assert.deepEqual(errors, []);
    }
    if (github) {
      assert.ok(
        results.get(`fixture_${githubToolIndex}`)?.includes("owner/repo"),
      );
      assert.ok(
        results
          .get(`fixture_${githubToolIndex + 1}`)
          ?.includes("GITHUB_BRANCH_PUSHED"),
      );
      assert.ok(
        results
          .get(`fixture_${githubToolIndex + 2}`)
          ?.includes("GITHUB_DEFAULT_PUSHED"),
      );
      assert.ok(
        results
          .get(`fixture_${githubToolIndex + 3}`)
          ?.includes("SIX_HELD_BOOTSTRAP_PIPES_PRIVATE"),
      );
      assert.ok(pipeChecked);
      assert.ok(detachedPID);
      if (fs.existsSync(path.join(pipeScope, "cgroup.procs")))
        assert.equal(
          fs.readFileSync(path.join(pipeScope, "cgroup.procs"), "utf8").trim(),
          "",
          "The complete prior namespace, including the detached native descendant, is dead",
        );
      assert.equal(githubApprovals, 1);
      assert.equal(
        gitCommand(path.join(root, "remote.git"), ["show", "trunk:git-proof"]),
        "NATIVE_GITHUB_GIT",
      );
    }
    if (nativeEnv)
      assert.ok(
        results.get("fixture_8")?.includes("GUEST_ENV_ISOLATED"),
        "No namespace process may expose the real parent key",
      );
    if (nativeWorker)
      assert.equal(
        refreshes,
        workerMethod === "key" ? 0 : 1,
        "Every namespace must reuse the selected native credential and its one official refresh",
      );
    if (nativeFs) {
      assert.equal(
        refreshes,
        nativeStoredKey ? 0 : 1,
        "Every native restart/decoy must reuse the selected original store",
      );
      const stored = JSON.parse(
        fs.readFileSync(
          auth.kind !== "fixture" ? auth.plan.authFs!.sourceAuthPath : "",
          "utf8",
        ),
      );
      assert.ok(
        nativeStoredKey
          ? stored.anthropic.key === fixtureAuth.key
          : (client === "claude"
              ? stored.claudeAiOauth.refreshToken
              : stored[nativeCodex ? "openai-codex" : "anthropic"].refresh) ===
              "fixture-rotated-refresh",
        "Only the selected original native credential may be used/rotated",
      );
      assert.ok(
        JSON.stringify(stored.unrelated).includes(
          "UNCHANGED_UNRELATED_PROVIDER",
        ),
      );
      assert.ok(
        !fs
          .readFileSync(path.join(state, "authorization.json"), "utf8")
          .includes("fixture-original-refresh"),
      );
      assert.ok(
        !fs
          .readFileSync(path.join(state, "config/launch.json"), "utf8")
          .includes("fixture-rotated-refresh"),
      );
    }
    console.log(
      JSON.stringify({
        client,
        requests,
        nativeTools: step,
        repeatedModelInputs:
          modelTimeline.length - new Set(modelTimeline.map(item => item.inputHash)).size,
        resumed,
        namespace: true,
        cgroup: true,
        oneTimeApproval: access,
        descriptorGrantRestart: grants,
        nativeEnvAuthentication: nativeEnv,
        mediatedNativeOAuth: nativeFs && !nativeStoredKey,
        readonlyStoredNativeKey: nativeStoredKey,
        boundedNativeWorker: nativeWorker,
        scopedGithub: github,
        githubApprovals,
        retainedPipeOpacity: pipeChecked,
        detachedNamespaceReaped: github && Boolean(detachedPID),
        refreshes,
      }),
    );
  } finally {
    try {
      if (session) await session.close();
      else {
        await mainView?.close();
        await mainWorker?.close();
      }
      await workerServer?.stop(true);
      if (gitServer) {
        gitServer.stdin.end();
        gitServer.kill();
        await gitServer.exited;
      }
      if (!retainFixtureState)
        fs.rmSync(root, { recursive: true, force: true });
    } finally {
      if (nativeEnv) delete process.env.ANTHROPIC_API_KEY;
      if (outsidePiDirectory === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = outsidePiDirectory;
    }
  }
}
for (const [client, authMode, name] of [
  ["pi", "codex", "native Codex receipt-bound tools"],
  ["opencode", "worker-codex", "native legacy OAuth tools"],
  ["opencode", "worker-token-sharing", "native token-sharing OAuth tools"],
  ["opencode", "worker-browser", "native browser OAuth tools"],
  ["opencode", "worker-openai-key", "native stored OpenAI key tools"],
] as const) {
  test.skipIf(
    !resolver || !helperFile || !process.env.AGENT_SAFE_TEST_RESPONSES,
  )(`${client}: ${name} and persisted exact-result grant restart`, () =>
    fullAcceptance(client, { access: true, grants: true, authMode }),
  );
}

test.skipIf(
  !resolver || !helperFile || !process.env.AGENT_SAFE_TEST_NATIVE_KEY,
)("pi: readonly stored native key and full shared pipeline", () =>
  fullAcceptance("pi", {
    access: true,
    grants: true,
    authMode: "mediated-key",
  }),
);

test.skipIf(
  !resolver || !helperFile || !process.env.AGENT_SAFE_TEST_NATIVE_WORKER,
)("opencode: bounded native worker and full shared pipeline", () =>
  fullAcceptance("opencode", {
    access: true,
    grants: true,
    authMode: "worker",
  }),
);

for (const client of ["pi", "claude", "opencode"] as Client[]) {
  test.skipIf(!resolver || !helperFile || !process.env.AGENT_SAFE_TEST_GITHUB)(
    `${client}: scoped native gh Git and six retained pipe opacity`,
    () => fullAcceptance(client, { access: true, grants: true, github: true }),
  );
  if (client !== "opencode")
    test.skipIf(
      !resolver || !helperFile || !process.env.AGENT_SAFE_TEST_NATIVE_FS,
    )(`${client}: mediated native OAuth refresh and full shared pipeline`, () =>
      fullAcceptance(client, {
        access: true,
        grants: true,
        authMode: "mediated",
      }),
    );
  if (client !== "opencode")
    test.skipIf(
      !resolver || !helperFile || !process.env.AGENT_SAFE_TEST_NATIVE_ENV,
    )(
      `${client}: native existing environment API-key private signer full pipeline`,
      () =>
        fullAcceptance(client, { access: true, grants: true, authMode: "env" }),
    );
  test.skipIf(!resolver || !helperFile || !process.env.AGENT_SAFE_TEST_GRANTS)(
    `${client}: persisted exact-result retained-FD session grant restart`,
    () => fullAcceptance(client, { access: true, grants: true }),
  );
  test.skipIf(!resolver || !helperFile)(
    `${client}: real tools, denial, discovery and exact resume inside enforced boundary`,
    () => fullAcceptance(client),
  );
  test.skipIf(!resolver || !helperFile || !process.env.AGENT_SAFE_TEST_ACCESS)(
    `${client}: request-only native shell one-time approval across enforced boundary`,
    () => fullAcceptance(client, { access: true }),
  );
}
