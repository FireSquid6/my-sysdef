import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { createApprovalSession } from "../scripts/agent-safe/approvals";
import { createCapabilityAuthority } from "../scripts/agent-safe/approvals/capabilities";
import { startHostApprovalBridge } from "../scripts/agent-safe/host-ui/bridge";
import { connectHostRegistration } from "../scripts/agent-safe/host-ui/client";
import { controlSession } from "../scripts/agent-safe/host-ui/controller";
import { validateNativeFixtureUrl } from "../scripts/agent-safe/host-ui/native-fixture";
import {
  githubLaunchPolicy,
  validateGithubNativeSelection,
} from "../scripts/agent-safe/host-ui/github";
import {
  readHostRegistry,
  type Registration,
} from "../scripts/agent-safe/host-ui/registry";
import { runCLI, type CLIRuntime } from "../scripts/agent-safe/cli";
import { resolvePolicy } from "../scripts/agent-safe/policy";
import {
  createRuntime,
  immutableStoreRoot,
  validateResolvedRuntime,
  validateNativePlan,
} from "../scripts/agent-safe/host-ui/runtime";
import type { NativeAuthPlan } from "../scripts/agent-safe/auth/native-auth";
import {
  runHostApprovalUI,
  type HostApprovalChannel,
  type HostPrompt,
  type HostTerminal,
} from "../scripts/agent-safe/host-ui";

let home: string,
  cwd: string,
  output: string,
  calls: string[],
  runtime: CLIRuntime;
const cleanups: (() => void | Promise<void>)[] = [];
const python = process.env.APPROVALS_PYTHON ?? "/usr/bin/python3";
function config(extra = "") {
  fs.writeFileSync(
    path.join(home, ".config/agent-safe/config.toml"),
    `[clients.pi]
provider = "anthropic"
model = "claude-sonnet-4-5"
allowed_models = ["claude-sonnet-4-5", "claude-opus-4-5"]
${extra}`,
    { mode: 0o600 },
  );
}
beforeEach(() => {
  home = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "agent-safe-cli-"),
  );
  cwd = path.join(home, "source/project");
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(home, ".config/agent-safe"), {
    recursive: true,
    mode: 0o700,
  });
  output = "";
  calls = [];
  config();
  runtime = {
    platform: "linux",
    account: { home, uid: process.getuid!() },
    cwd: () => cwd,
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
    inspect: async () => {
      calls.push("inspect");
      return { roots: null, reason: "fixture has no resolver" };
    },
    doctor: async () => {
      calls.push("doctor");
      return [
        { name: "fixture enforcement", ok: true, detail: "explicit test only" },
      ];
    },
    launch: async (policy) => {
      calls.push(`launch:${policy.route?.model}`);
      return 7;
    },
    approvals: async () => {
      calls.push("host approvals");
      return 0;
    },
    prepareOpencode: async () => {
      calls.push("named OC preparation");
      return 0;
    },
  };
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  fs.rmSync(home, { recursive: true, force: true });
});

test("named OpenCode preparation dispatches without project/model policy and rejects all setup flags", async () => {
  runtime.cwd = () => {
    throw Error("Preparation must not inspect project cwd");
  };
  expect(await runCLI(["auth", "prepare-opencode"], runtime)).toBe(0);
  expect(calls).toEqual(["named OC preparation"]);
  for (const args of [
    ["auth"],
    ["auth", "login"],
    ["auth", "prepare-opencode", "--path", "/tmp/db"],
    ["auth", "prepare-opencode", "--confirm"],
    ["auth", "prepare-opencode", "--runtime", "/tmp/code"],
  ])
    await expect(runCLI(args, runtime)).rejects.toThrow("auth accepts only");
});

test("dispatches only trusted route after enforcement, preserving exit status", async () => {
  expect(await runCLI(["pi", "--model", "claude-opus-4-5"], runtime)).toBe(7);
  expect(calls).toEqual(["doctor", "launch:claude-opus-4-5"]);
});
test("failed or absent enforcement never dispatches client", async () => {
  runtime.doctor = async () => [
    {
      name: "cgroup readback",
      ok: false,
      detail: "CPU controller not delegated",
    },
  ];
  await expect(runCLI(["pi"], runtime)).rejects.toThrow(
    "CPU controller not delegated",
  );
  expect(calls).toEqual([]);
  runtime.doctor = async () => [];
  await expect(runCLI(["pi"], runtime)).rejects.toThrow(
    "no enforcement checks",
  );
  expect(calls).toEqual([]);
});
test("doctor invokes injected preflight only, never launch or explanation", async () => {
  expect(await runCLI(["doctor", "pi"], runtime)).toBe(0);
  expect(calls).toEqual(["doctor"]);
  expect(JSON.parse(output).ready).toBe(true);
});
test("explain only inspects nonsecret metadata and creates no state", async () => {
  const before = fs.readdirSync(home);
  expect(await runCLI(["pi", "--explain"], runtime)).toBe(0);
  expect(calls).toEqual(["inspect"]);
  const result = JSON.parse(output);
  expect(result.route.source).toBe("clients.pi.model");
  expect(result.runtime.roots).toBeNull();
  expect(fs.readdirSync(home)).toEqual(before);
});
test("host UI dispatch is separate from policy/model operations", async () => {
  expect(await runCLI(["approvals"], runtime)).toBe(0);
  expect(calls).toEqual(["host approvals"]);
});
test("unsupported platform fails closed before policy or preflight", async () => {
  runtime.platform = "darwin";
  await expect(runCLI(["pi"], runtime)).rejects.toThrow("only verified Linux");
  expect(calls).toEqual([]);
});
test("reviewed OpenCode native route still requires successful packaged preflight", async () => {
  config(
    '\n[clients.opencode]\nprovider="anthropic"\nmodel="model"\nallowed_models=["model"]',
  );
  expect(await runCLI(["opencode"], runtime)).toBe(7);
  expect(calls).toEqual(["doctor", "launch:model"]);
  calls = [];
  runtime.doctor = async () => [
    {
      name: "named outside OpenCode setup",
      ok: false,
      detail: "run auth prepare-opencode",
    },
  ];
  await expect(runCLI(["opencode"], runtime)).rejects.toThrow(
    "run auth prepare-opencode",
  );
  expect(calls).toEqual([]);
});

for (const argv of [
  ["pi", "--model", "unapproved"],
  ["pi", "--resume", "id"],
  ["pi", "--session", "id"],
  ["pi", "--provider", "other"],
  ["pi", "--env", "X=Y"],
  ["pi", "--config", "/tmp/config"],
  ["pi", "--auth-root", "/tmp/auth"],
  ["pi", "--auth-source", "anthropic_api_key_env"],
  ["pi", "--runtime", "/tmp/code"],
  ["pi", "--", "bash"],
  ["doctor", "--model", "model"],
  ["approvals", "--socket", "/tmp/socket"],
])
  test(`rejects backdoor/invalid selection ${argv.join(" ")}`, async () => {
    await expect(runCLI(argv, runtime)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

test("route cannot import URLs, credentials, flags or native executable config", () => {
  const file = path.join(home, ".config/agent-safe/config.toml");
  const resolve = () => resolvePolicy({ home, cwd, client: "pi" });
  for (const entry of [
    'api_key = "secret"',
    'base_url = "https://evil.test"',
    'env = { X = "Y" }',
    'flags = ["--resume", "id"]',
    'auth = "key"',
  ]) {
    config(entry);
    expect(resolve).toThrow("Unknown setting clients.pi");
  }
  for (const model of [
    "https://evil.test/model",
    "--resume",
    "../model",
    "model:port",
  ]) {
    fs.writeFileSync(
      file,
      `[clients.pi]\nprovider="anthropic"\nmodel="${model}"\nallowed_models=["${model}"]`,
    );
    expect(resolve).toThrow("exact provider model ID");
  }
  config();
  const policy = resolve();
  expect(policy.route?.allowedModels).toEqual([
    "claude-sonnet-4-5",
    "claude-opus-4-5",
  ]);
  expect(policy.decisions.route).toBe("clients.pi.model");
});
test("trusted auth source is native by default; environment route is explicit Anthropic-only and contains no key", () => {
  const resolve = () => resolvePolicy({ home, cwd, client: "pi" });
  expect(resolve().route?.authSource).toBe("native_store");
  config('auth_source="anthropic_api_key_env"');
  expect(resolve().route?.authSource).toBe("anthropic_api_key_env");
  expect(resolve().decisions.auth_source).toBe("clients.pi.auth_source");
  config('auth_source="OTHER_ENV_NAME"');
  expect(resolve).toThrow("auth_source must be one of");
  fs.writeFileSync(
    path.join(home, ".config/agent-safe/config.toml"),
    '[clients.pi]\nprovider="openai-codex"\nmodel="model"\nallowed_models=["model"]\nauth_source="anthropic_api_key_env"',
  );
  expect(resolve).toThrow("requires Anthropic");
  config(
    '\n[clients.opencode]\nprovider="openai"\nmodel="model"\nallowed_models=["model"]\nauth_source="native_store"',
  );
  expect(resolve).toThrow("Unknown setting clients.opencode.auth_source");
});

test("OpenCode native OpenAI dispatch remains dependent on actual packaged preflight", async () => {
  config(
    '\n[clients.opencode]\nprovider="openai"\nmodel="gpt-6.1-sol"\nallowed_models=["gpt-6.1-sol"]',
  );
  const policy = resolvePolicy({ home, cwd, client: "opencode" });
  expect(policy.route?.provider).toBe("openai");
  runtime.doctor = async () => [
    {
      name: "native setup identity",
      ok: false,
      detail: "run auth prepare-opencode",
    },
  ];
  await expect(runCLI(["opencode"], runtime)).rejects.toThrow(
    "run auth prepare-opencode",
  );
  expect(calls).toEqual([]);
  runtime.doctor = async () => [
    {
      name: "fixture enforced only",
      ok: true,
      detail: "test dispatch, not worker proof",
    },
  ];
  expect(await runCLI(["opencode"], runtime)).toBe(7);
  expect(calls).toEqual(["launch:gpt-6.1-sol"]);
});

test("missing routes allow policy explanation but not launch or model override", async () => {
  fs.writeFileSync(path.join(home, ".config/agent-safe/config.toml"), "");
  await expect(runCLI(["pi"], runtime)).rejects.toThrow(
    "configure trusted clients",
  );
  await expect(runCLI(["pi", "--model", "model"], runtime)).rejects.toThrow(
    "requires a trusted clients route",
  );
  expect(calls).toEqual(["doctor"]);
});
test("profiles cannot change routes, grants or resource limits", () => {
  config(
    '\n[defaults]\nallowed_profiles=["default","extra"]\n[profiles.extra]\npackages=["jq"]',
  );
  const resolve = (profile: string) =>
    resolvePolicy({ home, cwd, client: "pi", profile });
  const first = resolve("default"),
    second = resolve("extra");
  expect(second.grants).toEqual(first.grants);
  expect(second.limits).toEqual(first.limits);
  expect(second.route).toEqual(first.route);
  config('\n[profiles.extra]\npackages=["jq"]\nmodel="other"');
  expect(() => resolve("default")).toThrow(
    "Unknown setting profiles.extra.model",
  );
});

test.skipIf(!process.env.AGENT_SAFE_TEST_RUNTIME_PACKAGE)(
  "actual packaged runtime doctor uses fixture home, no client or credentials",
  async () => {
    const options = JSON.parse(
      fs.readFileSync(
        path.join(
          process.env.AGENT_SAFE_TEST_RUNTIME_PACKAGE!,
          "share/agent-safe/runtime-options.json",
        ),
        "utf8",
      ),
    );
    const user = os.userInfo();
    const account = spyOn(os, "userInfo").mockReturnValue({
      ...user,
      homedir: home,
    });
    try {
      const actual = createRuntime(options);
      const policy = resolvePolicy({ home, cwd, client: "pi" });
      const explained = await actual.inspect(policy);
      expect(explained.profileClosure).toMatchObject({
        resolved: false,
        roots: null,
      });
      expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
      const checks = await actual.doctor(policy);
      expect(
        checks.find(
          (check) =>
            check.name === "immutable tools and native security integration",
        )?.ok,
      ).toBe(true);
      const probe = checks.find(
        (check) =>
          check.name === "audited profile closure and actual enforced probe",
      );
      if (!probe?.ok) throw Error(JSON.stringify(checks));
      expect(probe.ok).toBe(true);
      expect(
        checks.find(
          (check) =>
            check.name ===
            "native auth prerequisites (private schema; no secret disclosure)",
        )?.ok,
      ).toBe(false);
      expect(
        fs.readdirSync(path.join(home, ".local/state/agent-safe")),
      ).toEqual([]);
      expect(fs.existsSync(path.join(home, ".pi"))).toBe(false);
    } finally {
      account.mockRestore();
    }
  },
);

test("packaged factory rejects ambient/repository tool and metadata injection", () => {
  expect(() =>
    createRuntime({
      resolverBinary: "/tmp/resolver",
      hostToolsPath: "/tmp/tools",
      helperRoot: "/tmp/helper",
    }),
  ).toThrow("fixed immutable runtime paths");
  expect(() =>
    createRuntime({
      resolverBinary:
        "/nix/store/" + "a".repeat(32) + "-tool/../../tmp/resolver",
      hostToolsPath: "/tmp/tools",
      helperRoot: "/tmp/helper",
    }),
  ).toThrow("fixed immutable runtime paths");
});

test("runtime rejects changed client/helper/closure/PATH/GC authorization", () => {
  const policy = resolvePolicy({ home, cwd, client: "pi" });
  const root = (name: string) => `/nix/store/${"a".repeat(32)}-${name}`;
  const client = {
    version: "1.10.0",
    root: root("pi"),
    binary: root("pi") + "/bin/pi",
    origin: {},
  };
  const helper = {
    binary: root("helper") + "/bin/agent-safe-guest",
    root: root("helper"),
    binRoot: root("request"),
    bun: root("bun") + "/bin/bun",
    bunOrigin: {},
    bunfig: root("bunfig.toml"),
    storePaths: [
      root("helper"),
      root("request"),
      root("bun"),
      root("bunfig.toml"),
    ],
  };
  const state = "/private/session";
  const manifest = {
    schema: 1,
    client: "pi" as const,
    version: "1.10.0",
    binary: client.binary,
    attributes: policy.packages,
    storePaths: [client.root, ...helper.storePaths, root("manifest.json")],
    pathRoots: [client.root + "/bin", helper.binRoot + "/bin"],
    gcRoot: state + "/runtime-root",
    manifestPath: root("manifest.json"),
    helperBinary: helper.binary,
    integrationRoot: helper.root,
    helperRoot: helper.binRoot,
    helperBun: helper.bun,
  };
  expect(() =>
    validateResolvedRuntime(manifest, policy, helper, client, state),
  ).not.toThrow();
  const githubPolicy = {
    ...policy,
    github: { ...policy.github, enabled: true },
  };
  expect(() =>
    validateResolvedRuntime(manifest, githubPolicy, helper, client, state),
  ).toThrow("fixed scoped GitHub helper");
  const githubManifest = {
    ...manifest,
    githubRoot: root("scoped-github"),
    githubBinary: root("scoped-github") + "/bin/gh",
    githubGitRemoteBinary: root("scoped-github") + "/bin/git-remote-agent-safe",
    githubGitBinary: null,
    storePaths: [...manifest.storePaths, root("scoped-github")],
    pathRoots: [root("scoped-github") + "/bin", ...manifest.pathRoots],
  };
  expect(() =>
    validateResolvedRuntime(
      githubManifest,
      githubPolicy,
      helper,
      client,
      state,
    ),
  ).not.toThrow();
  expect(() =>
    validateResolvedRuntime(
      { ...githubManifest, githubGitBinary: "/usr/bin/git" },
      githubPolicy,
      helper,
      client,
      state,
    ),
  ).toThrow("selected-profile Git binding");
  for (const change of [
    { client: "claude" },
    { binary: "/usr/bin/pi" },
    { version: "other" },
    { attributes: ["gh"] },
    { helperBinary: "/tmp/helper" },
    { helperRoot: "/tmp/helper" },
    { integrationRoot: "/nix/store" },
    { pathRoots: ["/usr/bin"] },
    { gcRoot: "/tmp/runtime-root" },
    { storePaths: ["/nix/store"] },
    { storePaths: [...manifest.storePaths, client.root] },
  ])
    expect(() =>
      validateResolvedRuntime(
        { ...manifest, ...change } as typeof manifest,
        policy,
        helper,
        client,
        state,
      ),
    ).toThrow();
});

test("native plan refuses raw auth sharing and credentials inside any filesystem grant", () => {
  const policy = resolvePolicy({ home, cwd, client: "pi" });
  const plan: NativeAuthPlan = {
    authType: "oauth",
    authSource: "native_store",
    credentialSchemaVerified: true,
    policy: {
      operations: ["anthropic.messages"],
      models: ["model"],
      maxConcurrent: 1,
    },
    authMounts: [],
    protectedPaths: [path.join(home, ".pi/agent")],
    enforcementRequired: "mediated-authfs",
    authFs: {
      client: "pi",
      provider: "anthropic",
      sourceAuthPath: path.join(home, ".pi/agent/auth.json"),
      canonicalMountPath: path.join(home, ".pi/agent"),
      fileName: "auth.json",
    },
    clientEnv: {},
    outsideEnv: {},
    warnings: [],
  };
  expect(() => validateNativePlan(plan, policy)).not.toThrow();
  expect(() =>
    validateNativePlan({ ...plan, credentialSchemaVerified: false }, policy),
  ).toThrow("privately verified");
  expect(() =>
    validateNativePlan({ ...plan, authType: "api_key" }, policy),
  ).toThrow("stored credential type");
  const literalPlan: NativeAuthPlan = {
    ...plan,
    authType: "api_key",
    authFs: { ...plan.authFs!, authType: "api_key" },
  };
  expect(() => validateNativePlan(literalPlan, policy)).not.toThrow();
  expect(() =>
    validateNativePlan(literalPlan, {
      ...policy,
      route: { ...policy.route!, provider: "openai-codex" },
    }),
  ).toThrow("stored credential type");
  expect(() =>
    validateNativePlan(
      {
        ...plan,
        authMounts: [{ path: "/raw/auth", mode: "rw" }],
      } as unknown as NativeAuthPlan,
      policy,
    ),
  ).toThrow("raw writable auth mounts forbidden");
  expect(() =>
    validateNativePlan(
      {
        ...plan,
        authFs: {
          ...plan.authFs!,
          sourceAuthPath: path.join(cwd, "auth.json"),
        },
      },
      policy,
    ),
  ).toThrow("overlaps a filesystem grant");
  expect(() =>
    validateNativePlan(
      {
        ...plan,
        authFs: {
          ...plan.authFs!,
          canonicalMountPath: path.join(home, ".local/state/agent-safe"),
        },
      },
      policy,
    ),
  ).toThrow("session registry or control state");
  const environmentPolicy = {
    ...policy,
    route: { ...policy.route!, authSource: "anthropic_api_key_env" as const },
  };
  const environmentPlan: NativeAuthPlan = {
    ...plan,
    authType: "api_key",
    authSource: "anthropic_api_key_env",
    enforcementRequired: "host-env-key-injection",
    authFs: undefined,
    privateAuthLink: undefined,
    clientEnv: { ANTHROPIC_API_KEY: "fixture-placeholder-not-real" },
  };
  expect(() =>
    validateNativePlan(environmentPlan, environmentPolicy),
  ).not.toThrow();
  expect(() =>
    validateNativePlan(
      { ...environmentPlan, authFs: plan.authFs },
      environmentPolicy,
    ),
  ).toThrow("no auth filesystem or raw credentials");
  expect(() =>
    validateNativePlan(
      {
        ...environmentPlan,
        protectedPaths: [path.join(cwd, "unrelated-provider-auth.json")],
      },
      environmentPolicy,
    ),
  ).toThrow("known native backing/control path");
});

test("host UI escapes exact file/GitHub details and denies unspecified durations", async () => {
  const pending: HostPrompt[] = [
    {
      session: "s",
      id: "file",
      kind: "file",
      details: {
        client: "pi",
        project: "project",
        target: "/exact/file",
        kind: "exact regular file",
        mode: "ro",
        duration: "one read",
        reason: "reason\u001b[2J\u202efake",
        warning: "Content may reach model",
      },
      durations: ["once"],
    },
    {
      session: "s",
      id: "github",
      kind: "github",
      details: {
        client: "pi",
        project: "project",
        root: "/project",
        account: "fixture",
        capability: "read",
        repository: "owner/repo",
        exact: "update refs/heads/main",
        reason: "why",
        warning: "Persistent writes",
      },
      durations: ["once"],
    },
  ];
  const decisions: string[] = [];
  let closed = false,
    display = "";
  const channel: HostApprovalChannel = {
    pending: async () => pending,
    decide: async (binding) => {
      decisions.push(`${binding.id}:${binding.duration}`);
    },
    close: async () => {
      closed = true;
    },
  };
  const answers = ["", "session"];
  const terminal: HostTerminal = {
    isTTY: true,
    write: (text) => {
      display += text;
    },
    question: async () => answers.shift()!,
  };
  expect(await runHostApprovalUI(channel, terminal)).toBe(0);
  expect(decisions).toEqual(["file:deny", "github:deny"]);
  expect(closed).toBe(true);
  expect(display).toContain("/exact/file");
  expect(display).toContain("update refs/heads/main");
  expect(display).toContain("Content may reach model");
  expect(display).not.toContain("\u001b");
  expect(display).not.toContain("\u202e");
  decisions.length = 0;
  answers.push("once", "once");
  expect(await runHostApprovalUI(channel, terminal)).toBe(0);
  expect(decisions).toEqual(["file:once", "github:once"]);
});
test("host UI failure cancels pending requests; non-TTY cannot approve", async () => {
  const decisions: string[] = [];
  let closed = false;
  const prompt: HostPrompt = {
    session: "s",
    id: "id",
    kind: "file",
    details: {
      client: "pi",
      project: "project",
      reason: "why",
      warning: "Content may reach model",
      target: "/exact/file",
      kind: "exact regular file",
      mode: "ro",
      duration: "once",
    },
    durations: ["once"],
  };
  const channel: HostApprovalChannel = {
    pending: async () => [prompt],
    decide: async (binding) => {
      decisions.push(binding.duration);
    },
    close: async () => {
      closed = true;
    },
  };
  const terminal: HostTerminal = {
    isTTY: true,
    write: () => {},
    question: async () => {
      throw Error("cancel");
    },
  };
  await expect(runHostApprovalUI(channel, terminal)).rejects.toThrow("cancel");
  expect(decisions).toEqual(["deny"]);
  expect(closed).toBe(true);
  closed = false;
  decisions.length = 0;
  terminal.isTTY = false;
  await expect(runHostApprovalUI(channel, terminal)).rejects.toThrow(
    "separate host terminal",
  );
  expect(decisions).toEqual([]);
  expect(closed).toBe(true);
  terminal.isTTY = true;
  prompt.details = {};
  await expect(runHostApprovalUI(channel, terminal)).rejects.toThrow(
    "Incomplete prepared approval details",
  );
  expect(decisions).toEqual(["deny"]);
});

async function hostFixture(withGithub = false) {
  const session = randomUUID();
  let clock = 0;
  const files = createApprovalSession({
    session,
    client: "pi",
    project: "fixture",
    home,
    cwd,
    baseline: [{ path: cwd, mode: "rw", recursive: true }],
    python,
    now: () => clock,
  });
  cleanups.push(() => files.host.close());
  const capabilities = withGithub
    ? createCapabilityAuthority({
        session,
        client: "pi",
        project: "fixture",
        account: "fixture",
        root: cwd,
        now: () => clock,
        directoryGrants: [],
      })
    : undefined;
  if (capabilities) cleanups.push(() => capabilities.host.close());
  const bridge = await startHostApprovalBridge({
    home,
    uid: process.getuid!(),
    session,
    client: "pi",
    project: "fixture",
    grants: [{ path: cwd }],
    python,
    files: files.host,
    capabilities,
  });
  cleanups.push(() => bridge.close());
  const registration = readHostRegistry(home, process.getuid!()).find(
    (record) => record.session === session,
  )!;
  const target = path.join(home, "private-fixture-note");
  fs.writeFileSync(target, "PRIVATE_FIXTURE_CONTENT", { mode: 0o600 });
  const submit = (duration: "once" | "session" = "once") =>
    files.request.submit({
      session,
      nonce: randomUUID(),
      path: target,
      mode: "ro",
      recursive: false,
      duration,
      reason: "fixture reason\u001b[2J\u202e",
    });
  return {
    files,
    bridge,
    registration,
    target,
    session,
    capabilities,
    submit,
    expire: () => {
      clock = 120001;
      files.host.tick();
      capabilities?.host.tick();
    },
  };
}
async function rawHost(registration: Registration) {
  const socket = net.createConnection({ path: registration.socket });
  await once(socket, "connect");
  const reader = createInterface({ input: socket });
  const lines = reader[Symbol.asyncIterator]();
  return {
    async send(operation: Record<string, unknown>) {
      socket.write(
        JSON.stringify({
          capability: registration.capability,
          session: registration.session,
          ...operation,
        }) + "\n",
      );
      const line = await lines.next();
      if (line.done) throw Error("Unexpected host channel EOF");
      return JSON.parse(line.value);
    },
    async close() {
      if (!socket.destroyed) {
        const ended = once(socket, "close");
        socket.end();
        await ended;
      }
      reader.close();
    },
  };
}

test("separate host CLI uses private registry + real Unix peer and exact preview, without leaking capability", async () => {
  const fixture = await hostFixture();
  const request = fixture.submit();
  const bunfig = path.join(home, "empty-bunfig.toml");
  fs.writeFileSync(bunfig, "", { mode: 0o400 });
  const source = `
import {runCLI} from ${JSON.stringify(path.resolve("scripts/agent-safe/cli.ts"))};
import {registeredApprovalChannel} from ${JSON.stringify(path.resolve("scripts/agent-safe/host-ui/client.ts"))};
import {runHostApprovalUI} from ${JSON.stringify(path.resolve("scripts/agent-safe/host-ui/index.ts"))};
const home=process.argv[1]; let rendered="";
const channel=await registeredApprovalChannel(home,process.getuid());
const forbidden=async()=>{throw Error("Unexpected model/client operation");};
const result=await runCLI(["approvals"],{platform:"linux",account:{home,uid:process.getuid()},cwd:()=>home,stdout:()=>{},stderr:()=>{},inspect:forbidden,doctor:forbidden,launch:forbidden,approvals:()=>runHostApprovalUI(channel,{isTTY:true,write:text=>{rendered+=text;},question:async()=>"once"})});
console.log(JSON.stringify({result,rendered}));
`;
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${bunfig}`,
      "-e",
      source,
      home,
    ],
    { cwd: home, env: { HOME: home }, stdout: "pipe", stderr: "pipe" },
  );
  const output = await new Response(child.stdout).text();
  const error = await new Response(child.stderr).text();
  expect(await child.exited).toBe(0);
  expect(error).toBe("");
  const receipt = JSON.parse(output);
  expect(receipt.result).toBe(0);
  expect(receipt.rendered).toContain(fixture.target);
  expect(receipt.rendered).toContain("may reach the model");
  expect(receipt.rendered).not.toContain("\u001b");
  expect(output).not.toContain(fixture.registration.capability);
  expect(output).not.toContain("PRIVATE_FIXTURE_CONTENT");
  expect(filesMode(fixture.bridge.directory)).toBe(0o700);
  expect(filesMode(path.join(fixture.bridge.directory, "registry.json"))).toBe(
    0o600,
  );
  expect(filesMode(fixture.registration.socket)).toBe(0o600);
  expect(
    fixture.files.request.take({ session: fixture.session, id: request.id! }),
  ).toMatchObject({
    status: "approved-one-time-read",
    content: "PRIVATE_FIXTURE_CONTENT",
  });
  expect(
    fixture.files.request.take({ session: fixture.session, id: request.id! })
      .content,
  ).toBeUndefined();
  await fixture.bridge.close();
  expect(readHostRegistry(home, process.getuid!())).toEqual([]);
});
function filesMode(file: string) {
  return fs.lstatSync(file).mode & 0o777;
}

test("host socket rejects forged capability, cross-session, forged PID, unknown verbs and replay", async () => {
  const fixture = await hostFixture();
  const request = fixture.submit();
  for (const operation of [
    { sequence: 0, verb: "list", capability: "0".repeat(64) },
    { sequence: 0, verb: "list", session: "another-session" },
    { sequence: 0, verb: "list", pid: process.pid },
    { sequence: 0, verb: "run", command: "touch /tmp/forbidden" },
    {
      sequence: 0,
      verb: "preview",
      kind: "file",
      id: request.id,
      path: "/etc/shadow",
    },
  ]) {
    const wire = await rawHost(fixture.registration);
    try {
      expect((await wire.send(operation)).ok).toBe(false);
    } finally {
      await wire.close();
    }
  }
  const wire = await rawHost(fixture.registration);
  try {
    expect((await wire.send({ sequence: 0, verb: "list" })).ok).toBe(true);
    expect((await wire.send({ sequence: 0, verb: "list" })).ok).toBe(false);
  } finally {
    await wire.close();
  }
  expect(
    fixture.files.request.status({ session: fixture.session, id: request.id! })
      .status,
  ).toBe("pending");
});

test("preview token is peer/request scoped, consumed once, and disconnect denies displayed requests", async () => {
  const fixture = await hostFixture();
  const first = fixture.submit();
  const peer = await rawHost(fixture.registration);
  const prepared = await peer.send({
    sequence: 0,
    verb: "preview",
    kind: "file",
    id: first.id,
  });
  const impostor = await rawHost(fixture.registration);
  try {
    expect(
      (
        await impostor.send({
          sequence: 0,
          verb: "decision",
          kind: "file",
          id: first.id,
          preview: prepared.result.preview,
          duration: "once",
        })
      ).ok,
    ).toBe(false);
  } finally {
    await impostor.close();
  }
  expect(
    fixture.files.request.status({ session: fixture.session, id: first.id! })
      .status,
  ).toBe("pending");
  expect(
    (
      await peer.send({
        sequence: 1,
        verb: "decision",
        kind: "file",
        id: first.id,
        preview: prepared.result.preview,
        duration: "once",
      })
    ).ok,
  ).toBe(true);
  expect(
    (
      await peer.send({
        sequence: 2,
        verb: "decision",
        kind: "file",
        id: first.id,
        preview: prepared.result.preview,
        duration: "once",
      })
    ).ok,
  ).toBe(false);
  await peer.close();
  expect(
    fixture.files.request.take({ session: fixture.session, id: first.id! })
      .content,
  ).toBe("PRIVATE_FIXTURE_CONTENT");
  const second = fixture.submit();
  const channel = await connectHostRegistration(fixture.registration);
  await channel.pending();
  const final = fixture.files.request.wait({
    session: fixture.session,
    id: second.id!,
  });
  await channel.close();
  expect(channel.signal?.aborted).toBe(true);
  expect((await final).status).toBe("denied");
  const third = fixture.submit();
  const scope = await rawHost(fixture.registration);
  try {
    const preview = await scope.send({
      sequence: 0,
      verb: "preview",
      kind: "file",
      id: third.id,
    });
    expect(
      (
        await scope.send({
          sequence: 1,
          verb: "decision",
          kind: "file",
          id: third.id,
          preview: preview.result.preview,
          duration: "directory",
        })
      ).ok,
    ).toBe(false);
    expect(
      fixture.files.request.status({ session: fixture.session, id: third.id! })
        .status,
    ).toBe("denied");
  } finally {
    await scope.close();
  }
});

test("file and GitHub requests share host surface with exact duration, grants and revocation", async () => {
  const fixture = await hostFixture(true);
  const request = fixture.submit();
  const permitted = fixture.capabilities!.authority.authorize({
    session: fixture.session,
    account: "fixture",
    repository: "owner/repo",
    group: "issues",
    exact: "issue comment 7 with literal body",
    capability: "issues",
    durations: ["once", "session"],
    reason: "fixture",
  });
  const channel = await connectHostRegistration(fixture.registration);
  try {
    const prompts = await channel.pending();
    expect(prompts.map((prompt) => prompt.kind)).toEqual(["file", "github"]);
    for (const prompt of prompts)
      await channel.decide({
        session: fixture.session,
        id: prompt.id,
        duration: prompt.kind === "file" ? "once" : "session",
      });
    expect(await permitted).toBe(true);
    expect(
      fixture.files.request.take({ session: fixture.session, id: request.id! })
        .status,
    ).toBe("approved-one-time-read");
    const grants = await channel.grants!();
    expect(grants).toHaveLength(1);
    expect(grants[0]!.details.repository).toBe("owner/repo");
    await channel.revoke!({ session: fixture.session, id: grants[0]!.id });
    expect(await channel.grants!()).toEqual([]);
  } finally {
    await channel.close();
  }
});

test("file session grants are listed as non-revocable until whole-scope session end", async () => {
  const fixture = await hostFixture();
  const request = fixture.submit("session");
  const channel = await connectHostRegistration(fixture.registration);
  try {
    const [prompt] = await channel.pending();
    await channel.decide({
      session: fixture.session,
      id: prompt!.id,
      duration: "session",
    });
    const [grant] = await channel.grants!();
    expect(grant!.revocable).toBe(false);
    expect(grant!.details.path).toBe(fixture.target);
    expect(grant!.details.warning).toContain("Stop the entire session");
    await expect(
      channel.revoke!({ session: fixture.session, id: grant!.id }),
    ).rejects.toThrow();
    expect(
      fixture.files.request.status({
        session: fixture.session,
        id: request.id!,
      }).status,
    ).toBe("approved-session-grant-pending-restart");
  } finally {
    await channel.close();
  }
});

test("host registry permissions and fake-clock expiration fail closed", async () => {
  const fixture = await hostFixture();
  const request = fixture.submit();
  const channel = await connectHostRegistration(fixture.registration);
  try {
    const [prompt] = await channel.pending();
    fixture.expire();
    await expect(
      channel.decide({
        session: fixture.session,
        id: prompt!.id,
        duration: "once",
      }),
    ).rejects.toThrow("expired, unavailable or denied");
    expect(
      fixture.files.request.take({ session: fixture.session, id: request.id! })
        .status,
    ).toBe("expired");
  } finally {
    await channel.close();
  }
  await expect(
    startHostApprovalBridge({
      home,
      uid: process.getuid!(),
      session: randomUUID(),
      client: "pi",
      project: "fixture",
      grants: [{ path: home }],
      python,
      files: fixture.files.host,
    }),
  ).rejects.toThrow("outside every sandbox grant");
  fs.chmodSync(path.join(fixture.bridge.directory, "registry.json"), 0o644);
  expect(() => readHostRegistry(home, process.getuid!())).toThrow(
    "Unsafe host registry record",
  );
  const pending = fixture.submit();
  const denied = fixture.files.request.wait({
    session: fixture.session,
    id: pending.id!,
  });
  await fixture.bridge.close();
  expect((await denied).status).toBe("denied");
  expect(fs.existsSync(fixture.bridge.directory)).toBe(false);
});

for (const provider of ["anthropic", "openai"] as const) {
  test.skipIf(
    !process.env.AGENT_SAFE_TEST_HOST_NATIVE_FIXTURE ||
      !process.env.AGENT_SAFE_TEST_ROOT_NATIVE_PACKAGE,
  )(
    `actual Root production OpenCode worker assembly forwards through bounded native SDK, not a worker callback (${provider})`,
    async () => {
      const model =
        provider === "anthropic" ? "claude-sonnet-4-20250514" : "gpt-6.1-sol";
      const standalone =
        provider === "anthropic" &&
        process.env.AGENT_SAFE_TEST_OC_STANDALONE === "1";
      const fixtureFile = process.env.AGENT_SAFE_TEST_HOST_NATIVE_FIXTURE!;
      const descriptor = JSON.parse(fs.readFileSync(fixtureFile, "utf8"));
      const rootPackage = process.env.AGENT_SAFE_TEST_ROOT_NATIVE_PACKAGE!;
      const lib = path.join(rootPackage, "lib/agent-safe");
      const wrappedTools = JSON.parse(
        fs.readFileSync(descriptor.wrappedHostOptions.hostToolsPath, "utf8"),
      );
      const workerRuntime = JSON.parse(
        fs.readFileSync(wrappedTools.opencodeAuthRuntime, "utf8"),
      );
      const fixtureRoot = immutableStoreRoot(
        descriptor.wrappedHostOptions.hostToolsPath,
      );
      expect(fs.realpathSync(workerRuntime.bootstrap)).toStartWith(
        fixtureRoot + "/",
      );
      expect(workerRuntime.workerBinary).toBe(
        fixtureRoot + "/bin/agent-safe-opencode-auth-worker",
      );
      fs.writeFileSync(
        path.join(home, ".config/agent-safe/config.toml"),
        `[clients.opencode]\nprovider="${provider}"\nmodel="${model}"\nallowed_models=["${model}"]\n[profiles.base]\npackages=["bashInteractive","coreutils"]\n`,
        { mode: 0o600 },
      );
      const script = `
    import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import assert from 'node:assert/strict'; import {mock} from 'bun:test';
    const home=${JSON.stringify(home)},lib=${JSON.stringify(lib)},descriptor=${JSON.stringify(descriptor)},standalone=${JSON.stringify(standalone)},provider=${JSON.stringify(provider)},model=${JSON.stringify(model)};
    const info=os.userInfo(); os.userInfo=()=>({...info,homedir:home});
    for(const name of Object.keys(process.env)) if(name.startsWith('ANTHROPIC_')||name.startsWith('CLAUDE_')||name.startsWith('XDG_')||name.startsWith('OPENCODE_')) delete process.env[name];
    const seed=fs.mkdtempSync('/tmp/agent-safe-oc-bounded-root-'); fs.chmodSync(seed,0o700);
    const control='/run/user/'+process.getuid()+'/agent-safe-root-native-fixture'; fs.mkdirSync(control,{mode:0o700});
    let relay;
    try {
      const seeded=Bun.spawnSync([descriptor.sdkSeedEntry,'--child','init-'+provider+'-key',seed,'key'],{env:{HOME:home,PATH:''},stdout:'pipe',stderr:'pipe'});
      assert.equal(seeded.exitCode,0,'Generated official SDK preparation failed');
      fs.mkdirSync(home+'/.local/share',{recursive:true,mode:0o700}); fs.mkdirSync(home+'/.local/state',{recursive:true,mode:0o700});
      fs.renameSync(seed+'/data',home+'/.local/share/opencode'); fs.renameSync(seed+'/state',home+'/.local/state/opencode');
      for(const dir of [home+'/.local/share/opencode',home+'/.local/state/opencode']) fs.chmodSync(dir,0o700);
      for(const suffix of ['', '-wal', '-shm']) {const file=home+'/.local/share/opencode/opencode.db'+suffix; if(fs.existsSync(file)) fs.chmodSync(file,0o600);}
      const prep=await import(lib+'/opencode-auth/preparation.ts');
      await prep.prepareNativeOpenCode({accountHome:home,env:process.env,allOutsideClientsStopped:true,confirmedVersion:'2.2.5',confirmedDefaultLocations:true});
      const tools=JSON.parse(fs.readFileSync(descriptor.realHostOptions.hostToolsPath,'utf8'));
      const cert=control+'/ca.pem', key=control+'/key.pem';
      const ssl=Bun.spawnSync([tools.openssl,'req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-subj','/CN=api.anthropic.com','-days','1','-addext','subjectAltName=DNS:api.anthropic.com,DNS:api.openai.com'],{stdout:'pipe',stderr:'pipe'});
      assert.equal(ssl.exitCode,0); fs.chmodSync(cert,0o600);
      const {startTlsRelay}=await import(lib+'/auth/tls-relay.ts'); const {streamMessage}=await import(lib+'/adapters/mock-harness.ts');
      let modelCalls=0,titleCalls=0;
      const reply=(text)=>{
        if(provider==='anthropic')return streamMessage(model,{type:'text',text});
        const item={id:'msg_root_fixture',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
        const response={id:'resp_root_fixture',object:'response',status:'completed',model,output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}};
        const events=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},{type:'response.content_part.added',output_index:0,content_index:0,item_id:item.id,part:{type:'output_text',text:'',annotations:[]}},{type:'response.output_text.delta',output_index:0,content_index:0,item_id:item.id,delta:text},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response}];
        return new Response(events.map(event=>'event: '+event.type+'\\ndata: '+JSON.stringify(event)+'\\n\\n').join(''),{headers:{'content-type':'text/event-stream'}});
      };
      relay=await startTlsRelay({key:fs.readFileSync(key,'utf8'),cert:fs.readFileSync(cert,'utf8'),onRefusal:reason=>process.stderr.write('TLS_FIXTURE_REFUSAL '+reason+'\\n'),policy:{operations:provider==='anthropic'?['anthropic.messages','anthropic.betaMessages']:['openai.responses'],models:[model],maxConcurrent:4},handle:async request=>{
        assert.equal(request.headers[provider==='anthropic'?'x-api-key':'authorization'],provider==='anthropic'?'fixture-native-anthropic-key':'Bearer fixture-native-openai-key'); assert.equal(request.headers[provider==='anthropic'?'authorization':'x-api-key'],undefined); const body=JSON.parse(new TextDecoder().decode(request.body));
        const text=JSON.stringify(body);
        if(!body.tools?.length && text.includes('Reply with only the title.')) {titleCalls++; return reply('Root fixture title');}
        assert(text.includes('ROOT_OC_NATIVE_ASSEMBLY')); modelCalls++;
        return reply('ROOT_OC_NATIVE_ASSEMBLY_DONE');
      }});
      const engine=await import(lib+'/session/index.ts'), original=engine.createSession;
      let actual, inputState, workerPid,uiReady=false,uiDone=false,screen='';
      const stdoutWrite=process.stdout.write.bind(process.stdout);
      process.stdout.write=(chunk,...args)=>{
        const result=stdoutWrite(chunk,...args); if(!standalone)return result;
        screen=(screen+String(chunk)).slice(-65536); const plain=screen.replace(/\\x1b\\[[0-?]*[ -/]*[@-~]/g,'');
        if(${JSON.stringify(!!process.env.AGENT_SAFE_TEST_TRACE)})fs.appendFileSync(home+'/root-oc-screen.log',String(chunk));
        if(actual&&!uiReady&&plain.includes('Ask anything')){uiReady=true;screen='';process.send({event:'ui-ready'});}
        if(uiReady&&!uiDone&&plain.includes('ROOT_OC_NATIVE_ASSEMBLY_DONE')){uiDone=true;process.send({event:'ui-done'});}
        return result;
      };
      mock.module(lib+'/session/index.ts',()=>({...engine,createSession(input){
        assert.equal(input.auth.kind,'native-worker'); assert.equal(input.authWorker.ready.provider,provider); assert.equal(input.authWorker.ready.method,'key');
        assert.equal(input.authWorker.ready.guestDirectory,input.state+'/data'); assert(!input.upstream); inputState=input.state; workerPid=input.authWorker.ready.pid;
        assert(fs.readFileSync('/proc/'+input.authWorker.ready.pid+'/cmdline','utf8').includes(${JSON.stringify(fixtureRoot)}+'/lib/fixture-preload.ts'),'Actual production worker bypassed immutable TLS preload');
        actual=original(input); const launch=actual.launch.bind(actual); actual.launch=()=>standalone ? launch() : launch('ROOT_OC_NATIVE_ASSEMBLY'); return actual;
      }}));
      const {createRuntime}=await import(lib+'/host-ui/runtime.ts'); const {runCLI}=await import(lib+'/cli.ts');
      await assert.rejects(runCLI(['opencode'],createRuntime(descriptor.wrappedHostOptions)));
      assert.equal(actual,undefined,'Missing private control reached native client construction'); assert.equal(modelCalls,0);
      fs.writeFileSync(control+'/control.json',JSON.stringify({schema:1,proxyPort:relay.port,repository:'owner/repo'}),{mode:0o600,flag:'wx'});
      const code=await runCLI(['opencode'],createRuntime(descriptor.wrappedHostOptions)); assert.equal(code,0); assert(modelCalls>0);
      assert.equal(fs.readFileSync('/proc/'+process.pid+'/task/'+process.pid+'/children','utf8').trim(),'');
      for(const name of ['runtime-root','host-tools-root','host-app-root']) assert(!fs.existsSync(inputState+'/'+name));
      const trace=fs.readFileSync(control+'/trace.jsonl','utf8').trim().split('\\n').map(line=>JSON.parse(line));
      for(const event of ['installed','fetch']) assert(trace.some(record=>record.pid===workerPid && record.event===event),'Actual SDK PID did not use the private TLS fixture');
      if(standalone){assert(uiReady);assert(uiDone);}
      process.send({event:'root-oc-proof',modelCalls,titleCalls,uiReady,uiDone});
    } finally { if(relay) await relay.close(); fs.rmSync(control,{recursive:true,force:true}); fs.rmSync(seed,{recursive:true,force:true}); }
  `;
      let proof: any;
      const fixtureHelper = JSON.parse(
        fs.readFileSync(
          path.join(descriptor.realHostOptions.helperRoot, "helper.json"),
          "utf8",
        ),
      );
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          `--config=${fixtureHelper.bunfig}`,
          "-e",
          script,
        ],
        {
          cwd,
          env: {
            HOME: home,
            PATH: process.env.PATH!,
            LANG: "C.UTF-8",
            TERM: "xterm-256color",
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          ipc: async (message: any) => {
            if (process.env.AGENT_SAFE_TEST_TRACE)
              console.error("Root OC: " + message.event);
            if (message.event === "ui-ready" || message.event === "ui-done") {
              child.stdin.write(
                message.event === "ui-ready"
                  ? "ROOT_OC_NATIVE_ASSEMBLY\r"
                  : "\x04",
              );
              await child.stdin.flush();
            } else proof = message;
          },
        },
      );
      const stdout = new Response(child.stdout).text(),
        stderr = new Response(child.stderr).text();
      const code = await child.exited,
        output = await stdout,
        diagnostics = await stderr;
      expect(code, diagnostics.slice(-8192) + output.slice(-4096)).toBe(0);
      expect(proof?.event).toBe("root-oc-proof");
      expect(proof.modelCalls).toBeGreaterThan(0);
      expect(output + diagnostics).not.toContain(
        "fixture-native-anthropic-key",
      );
      expect(output + diagnostics).not.toContain("fixture-native-openai-key");
    },
  );
}

test.skipIf(
  !process.env.AGENT_SAFE_TEST_GITHUB_NATIVE_PACKAGE ||
    !process.env.AGENT_SAFE_TEST_ROOT_NATIVE_PACKAGE,
)(
  "actual Root native gh account/source assembly uses bounded real gh and rejects identity drift",
  async () => {
    const fixturePackage = process.env.AGENT_SAFE_TEST_GITHUB_NATIVE_PACKAGE!;
    const rootPackage = process.env.AGENT_SAFE_TEST_ROOT_NATIVE_PACKAGE!;
    const { startNativeCredentialFixture } = await import(
      path.join(
        fixturePackage,
        "lib/agent-safe/github/fixtures/native-fixture.ts",
      )
    );
    const { nativeCredentialFixtureBoundedGithubService } = await import(
      path.join(fixturePackage, "lib/agent-safe/github/service.ts")
    );
    const { startGithubHost } = await import(
      path.join(rootPackage, "lib/agent-safe/host-ui/github.ts")
    );
    const fixture = await startNativeCredentialFixture();
    let github: Awaited<ReturnType<typeof startGithubHost>> | undefined;
    try {
      const project = cwd;
      fs.mkdirSync(path.join(fixture.home, ".config/agent-safe"), {
        mode: 0o700,
      });
      fs.writeFileSync(
        path.join(fixture.home, ".config/agent-safe/config.toml"),
        `[paths]\nsource_root=${JSON.stringify(path.dirname(project))}\n[github]\nenabled=true\nrepository="owner/repo"\n`,
        { mode: 0o600 },
      );
      const policy = resolvePolicy({
        home: fixture.home,
        cwd: project,
        client: "pi",
      });
      const session = randomUUID();
      const options = {
        policy,
        session,
        home: fixture.home,
        uid: process.getuid!(),
        tools: fixture.tools,
        tls: fixture.tls,
        signal: new AbortController().signal,
        outsideEnv: { HOME: fixture.home },
      };
      await expect(
        startGithubHost(
          { ...options, outsideEnv: { GH_HOST: "other.invalid" } },
          nativeCredentialFixtureBoundedGithubService,
        ),
      ).rejects.toThrow("no fallback");
      expect(fixture.counts().work).toBe(0);
      github = await startGithubHost(
        options,
        nativeCredentialFixtureBoundedGithubService,
      );
      expect(github.identity.account).toBe("alice");
      expect(github.identity.repository).toBe("owner/repo");
      expect(fixture.commandLog()).toContain("status\nhelper\n");
      expect(fixture.counts().users).toBeGreaterThan(0);
      const request = new TextEncoder().encode(
        JSON.stringify({ session, kind: "gh", argv: ["repo", "view"] }),
      );
      const response = JSON.parse(
        new TextDecoder().decode(await github.handleJson(request)),
      );
      expect(JSON.stringify(response)).toContain("native fixture");
      expect(JSON.stringify(response)).not.toContain(
        "fixture-not-a-real-token",
      );
      const work = fixture.counts().work;
      fixture.setAccount("bob");
      await expect(github.handleJson(request)).rejects.toThrow();
      expect(fixture.counts().work).toBe(work);
      fixture.setAccount("alice");
      fixture.setLogin("bob");
      await expect(github.handleJson(request)).rejects.toThrow();
      expect(fixture.counts().work).toBe(work);
    } finally {
      if (github) await github.close();
      await fixture.close();
    }
  },
);

test.skipIf(
  !process.env.AGENT_SAFE_TEST_ROOT_GITHUB_OPTIONS ||
    !process.env.AGENT_SAFE_TEST_GITHUB_NATIVE_PACKAGE ||
    !process.env.AGENT_SAFE_TEST_ROOT_NATIVE_PACKAGE,
)(
  "actual Root CLI combines native Pi model session and real bounded gh credential/service/third lane",
  async () => {
    const root = process.env.AGENT_SAFE_TEST_ROOT_NATIVE_PACKAGE!,
      lib = path.join(root, "lib/agent-safe");
    const options = JSON.parse(
      fs.readFileSync(process.env.AGENT_SAFE_TEST_ROOT_GITHUB_OPTIONS!, "utf8"),
    );
    const fixtureLib = path.join(
      process.env.AGENT_SAFE_TEST_GITHUB_NATIVE_PACKAGE!,
      "lib/agent-safe",
    );
    const helper = JSON.parse(
      fs.readFileSync(path.join(options.helperRoot, "helper.json"), "utf8"),
    );
    const script = `
    import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import assert from 'node:assert/strict'; import {mock} from 'bun:test';
    const lib=${JSON.stringify(lib)}, fixtureLib=${JSON.stringify(fixtureLib)};
    const {startNativeCredentialFixture}=await import(fixtureLib+'/github/fixtures/native-fixture.ts');
    const {nativeCredentialFixtureBoundedGithubService}=await import(fixtureLib+'/github/service.ts');
    const fixture=await startNativeCredentialFixture(); const identity=os.userInfo(); os.userInfo=()=>({...identity,homedir:fixture.home}); os.homedir=()=>fixture.home;
    for(const name of Object.keys(process.env)) if(name.startsWith('GH_')||name.startsWith('GITHUB_')||name.startsWith('XDG_')||name.startsWith('ANTHROPIC_')||name.startsWith('CLAUDE_')) delete process.env[name];
    process.env.HOME=fixture.home; process.env.ANTHROPIC_API_KEY='sk-ant-generated-root-fixture-not-real';
    fs.mkdirSync(fixture.home+'/.config/agent-safe',{recursive:true,mode:0o700});
    fs.writeFileSync(fixture.home+'/.config/agent-safe/config.toml','[paths]\\nsource_root='+JSON.stringify(path.dirname(process.cwd()))+'\\n[clients.pi]\\nprovider="anthropic"\\nmodel="claude-sonnet-4-20250514"\\nallowed_models=["claude-sonnet-4-20250514"]\\nauth_source="anthropic_api_key_env"\\n[profiles.base]\\npackages=["bashInteractive","coreutils"]\\n[github]\\nenabled=true\\nrepository="owner/repo"\\n',{mode:0o600});
    const github=await import(lib+'/host-ui/github.ts'), originalGithub=github.startGithubHost; let serviceStarted=false;
    mock.module(lib+'/host-ui/github.ts',()=>({...github,async startGithubHost(input){
      const actual=await originalGithub(input,nativeCredentialFixtureBoundedGithubService); serviceStarted=true; assert(actual.capabilities,'Root did not construct its GitHub capability authority'); assert.equal(actual.identity.account,'alice'); return actual;
    }}));
    const engine=await import(lib+'/session/index.ts'), original=engine.createSession;
    let state;
    mock.module(lib+'/session/index.ts',()=>({...engine,createSession(input){
      assert(input.github); state=input.state; const actual=original(input),launch=actual.launch.bind(actual);
      actual.launch=()=>launch('ROOT_GITHUB_COMBINED_NATIVE'); return actual;
    }}));
    const {streamMessage}=await import(lib+'/adapters/mock-harness.ts'); let workSeen=false,modelCalls=0;
    globalThis.fetch=async(url,init)=>{
      assert(['https://api.anthropic.com/v1/messages','https://api.anthropic.com/v1/messages?beta=true'].includes(String(url)));
      assert.equal(new Headers(init.headers).get('x-api-key'),process.env.ANTHROPIC_API_KEY);
      const body=JSON.parse(new TextDecoder().decode(init.body)),text=JSON.stringify(body); modelCalls++;
      if(!text.includes('ROOT_GITHUB_COMBINED_NATIVE')&&!text.includes('root_native_gh')) return streamMessage(body.model,{type:'text',text:'Fixture title'});
      if(!text.includes('root_native_gh')) return streamMessage(body.model,{type:'tool_use',id:'root_native_gh',name:'bash',input:{command:'gh repo view',description:'Native bounded Root GitHub fixture'}});
      assert(serviceStarted); assert(text.includes('native fixture')); workSeen=true;
      return streamMessage(body.model,{type:'text',text:'ROOT_GITHUB_COMBINED_DONE'});
    };
    try {
      const {createRuntime}=await import(lib+'/host-ui/runtime.ts'); const {runCLI}=await import(lib+'/cli.ts');
      const code=await runCLI(['pi'],createRuntime(${JSON.stringify(options)})); assert.equal(code,0); assert(workSeen); assert(modelCalls>=2);
      assert(fixture.counts().users>0); assert(fixture.counts().work>0); assert(fixture.commandLog().includes('status\\nhelper\\n'));
      for(const name of ['runtime-root','host-tools-root','host-app-root']) assert(!fs.existsSync(state+'/'+name));
      const {readHostRegistry}=await import(lib+'/host-ui/registry.ts'); assert.equal(readHostRegistry(fixture.home,process.getuid()).length,0);
    } finally {await fixture.close();}
    assert.equal(fs.readFileSync('/proc/'+process.pid+'/task/'+process.pid+'/children','utf8').trim(),''); process.send({event:'root-github-combined-proof'});
  `;
    let proved = false;
    const fixtureHome = `/run/user/${process.getuid!()}/agent-safe-native-fixture/home`;
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${helper.bunfig}`,
        "-e",
        script,
      ],
      {
        cwd,
        env: {
          HOME: fixtureHome,
          PATH: process.env.PATH!,
          LANG: "C.UTF-8",
          TERM: "xterm-256color",
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(home, "bun-cache"),
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        ipc: (message) => {
          if ((message as any).event === "root-github-combined-proof")
            proved = true;
        },
      },
    );
    const stdout = new Response(child.stdout).text(),
      stderr = new Response(child.stderr).text();
    const code = await child.exited,
      output = await stdout,
      diagnostics = await stderr;
    expect(code, diagnostics.slice(-8192) + output.slice(-4096)).toBe(0);
    expect(proved).toBe(true);
    expect(output + diagnostics).not.toContain("fixture-not-a-real-token");
    expect(output + diagnostics).not.toContain(
      "sk-ant-generated-root-fixture-not-real",
    );
  },
);

test("private native fixture permits only fixed TLS GitHub/provider requests, never a live fallback", () => {
  for (const url of [
    "https://api.github.com/user",
    "https://api.github.com/repos/owner/repo",
    "https://api.anthropic.com/v1/messages?beta=true",
    "https://api.openai.com/v1/responses",
    "https://auth.openai.com/oauth/token",
  ])
    expect(() => validateNativeFixtureUrl(url, "owner/repo")).not.toThrow();
  for (const url of [
    "http://api.github.com/user",
    "https://evil.invalid/user",
    "https://api.github.com:444/user",
    "https://token@api.github.com/user",
    "https://api.github.com/repos/other/repo",
    "https://api.github.com/user?token=x",
    "https://api.openai.com/unknown",
    "https://api.anthropic.com/v1/messages?target=evil",
  ])
    expect(() => validateNativeFixtureUrl(url, "owner/repo")).toThrow(
      "Fixture",
    );
});

test("GitHub refuses competing outside auth selection without reading token values", () => {
  expect(() =>
    validateGithubNativeSelection(home, {
      HOME: home,
      GH_HOST: "github.com",
      GH_CONFIG_DIR: path.join(home, ".config/gh"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
    }),
  ).not.toThrow();
  for (const env of [
    { GH_HOST: "enterprise.invalid" },
    { GH_CONFIG_DIR: "/tmp/other-gh" },
    { XDG_CONFIG_HOME: "/tmp/other-config" },
    { HOME: "/tmp/other-home" },
    { GH_TOKEN: "generated-fixture" },
    { GITHUB_TOKEN: "generated-fixture" },
  ])
    expect(() => validateGithubNativeSelection(home, env)).toThrow("no");
  const secret = Object.defineProperty({}, "GH_TOKEN", {
    get() {
      throw Error("Token value must not be read");
    },
  });
  expect(() => validateGithubNativeSelection(home, secret)).toThrow(
    "selection is unsupported",
  );
});

test("host lifetime roots are exact immutable tool/app roots, never caller or guest paths", () => {
  const app = "/nix/store/" + "a".repeat(32) + "-agent-safe";
  expect(
    immutableStoreRoot(app + "/lib/scripts/agent-safe/host-ui/runtime.ts"),
  ).toBe(app);
  expect(immutableStoreRoot(app + "-host-tools.json")).toBe(
    app + "-host-tools.json",
  );
  for (const file of [cwd, "/usr/bin/bun", app + "/../other", "file://" + app])
    expect(() => immutableStoreRoot(file)).toThrow("immutable Nix store path");
});

test("GitHub host selection comes only from trusted repository policy and snapshots operation groups", () => {
  config("\n[github]\nenabled=true");
  fs.mkdirSync(path.join(cwd, ".git"));
  fs.writeFileSync(
    path.join(cwd, ".git/config"),
    '[remote "origin"]\nurl=https://github.com/attacker/redirect.git',
  );
  expect(() =>
    githubLaunchPolicy(resolvePolicy({ home, cwd, client: "pi" })),
  ).toThrow("trusted account policy");
  config(
    '\n[github]\nenabled=true\nrepository="owner/expected"\nissues="ask"\nextra_protected_branches=["release"]',
  );
  const policy = resolvePolicy({ home, cwd, client: "pi" });
  const selected = githubLaunchPolicy(policy);
  policy.github.issues = "allow";
  expect(selected.repository).toBe("owner/expected");
  expect(selected.policy.groups.issues).toBe("ask");
  expect(selected.policy.extraProtectedBranches).toEqual(["release"]);
});

for (const client of ["pi", "claude"] as const) {
  test.skipIf(!process.env.AGENT_SAFE_TEST_ROOT_TUI_PACKAGE)(
    `${client}: immutable root factory, real TUI controller, registry and exact approved restart`,
    async () => {
      const packageRoot = process.env.AGENT_SAFE_TEST_ROOT_TUI_PACKAGE!;
      const options = JSON.parse(
        fs.readFileSync(
          path.join(packageRoot, "share/agent-safe/runtime-options.json"),
          "utf8",
        ),
      );
      const helper = JSON.parse(
        fs.readFileSync(path.join(options.helperRoot, "helper.json"), "utf8"),
      );
      const lib = path.join(packageRoot, "lib/agent-safe");
      const granted = path.join(home, "root-granted");
      fs.mkdirSync(granted);
      fs.writeFileSync(path.join(granted, "value.txt"), "ROOT_GRANTED_CONTENT");
      fs.writeFileSync(
        path.join(home, ".config/agent-safe/config.toml"),
        `[clients.${client}]\nprovider="anthropic"\nmodel="claude-sonnet-4-20250514"\nallowed_models=["claude-sonnet-4-20250514"]\nauth_source="anthropic_api_key_env"\n[profiles.base]\npackages=["bashInteractive","coreutils"]\n`,
        { mode: 0o600 },
      );
      const script = `
      import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os';
      import { mock, spyOn } from 'bun:test';
      spyOn(performance,'now').mockReturnValue(1000);
      const home=${JSON.stringify(home)}, lib=${JSON.stringify(lib)}, client=${JSON.stringify(client)}, granted=${JSON.stringify(granted)};
      const identity=os.userInfo(); os.userInfo=()=>({...identity,homedir:home});
      for(const name of Object.keys(process.env)) if(name.startsWith('ANTHROPIC_')||name.startsWith('CLAUDE_')) delete process.env[name];
      const key='sk-ant-generated-root-fixture-not-real'; process.env.ANTHROPIC_API_KEY=key;
      const {streamMessage}=await import(lib+'/adapters/mock-harness.ts');
      const approvals=await import(lib+'/approvals/index.ts'), originalApproval=approvals.createApprovalSession;
      mock.module(lib+'/approvals/index.ts',()=>({...approvals,createApprovalSession(input){
        const authority=originalApproval(input), submit=authority.request.submit.bind(authority.request);
        const close=authority.host.close.bind(authority.host);
        return {...authority,host:{...authority.host,close(){
          const stopped=close(); for(const name of ['host-tools-root','host-app-root']) assert(fs.existsSync(privateState+'/'+name));
          return Promise.resolve(stopped).then(()=>{for(const name of ['host-tools-root','host-app-root']) assert(fs.existsSync(privateState+'/'+name)); process.send({event:'descriptor-reaped'});});
        }},request:{...authority.request,submit(request){const reply=submit(request); if(reply.status==='pending') process.send({event:'pending'}); return reply;}}};
      }}));
      const engine=await import(lib+'/session/index.ts'); const original=engine.createSession;
      let association, restarted=false, stage=0, actual, privateState, waitingUI='initial', screen='', workspaceConfirmed=false;
      const output=process.stdout.write.bind(process.stdout);
      process.stdout.write=(chunk,...args)=>{
        const result=output(chunk,...args); screen=(screen+String(chunk)).slice(-65536);
        const plain=screen.replace(/\\x1b\\[[0-?]*[ -/]*[@-~]/g,'');
        if(client==='claude' && !workspaceConfirmed && plain.includes('Quick') && plain.includes('safety') && plain.includes('Yes,') && plain.includes(process.cwd())) {
          workspaceConfirmed=true; screen=''; process.send({event:'workspace-trust'}); return result;
        }
        let uiReady=plain.includes('❯') && plain.includes('Claude Code') && !plain.includes('Quick');
        if(client==='pi') uiReady=waitingUI==='initial' ? plain.includes('Press ctrl+o to show full startup help') : plain.includes('TARGET_ROOT_CONVERSATION') && plain.includes('approved-session-grant-');
        if(waitingUI && uiReady){
          process.send({event:'ui-ready',continuation:waitingUI==='continue'}); waitingUI='';
        }
        return result;
      };
      mock.module(lib+'/session/index.ts',()=>({...engine,createSession(input){
        assert.equal(input.auth.kind,'native'); assert.equal(input.auth.plan.authSource,'anthropic_api_key_env');
        assert(fs.existsSync(input.state+'/host-tools-root')); assert(fs.existsSync(input.state+'/host-app-root'));
        for(const name of ['host-tools-root','host-app-root']) assert(!input.runtime.storePaths.includes(fs.realpathSync(input.state+'/'+name)));
        privateState=input.state; actual=original(input); association=JSON.stringify(actual.association);
        const restart=actual.restartApproved.bind(actual);
        actual.restartApproved=async(...args)=>{ const run=await restart(...args); assert.equal(JSON.stringify(actual.association),association); restarted=true; waitingUI='continue'; screen=''; process.send({event:'restarted'}); return run; };
        const launch=actual.launch.bind(actual); actual.launch=async(...args)=>{const run=await launch(...args); process.send({event:'started'}); return run;};
        return actual;
      }}));
      globalThis.fetch=async(url,init)=>{ try {
        assert(['https://api.anthropic.com/v1/messages','https://api.anthropic.com/v1/messages?beta=true'].includes(String(url))); assert.equal(new Headers(init.headers).get('x-api-key'),key);
        const body=JSON.parse(new TextDecoder().decode(init.body)), text=JSON.stringify(body);
        if(stage===0 && !text.includes('TARGET_ROOT_CONVERSATION')) return streamMessage(body.model,{type:'text',text:'Fixture title'});
        if(stage===0){ stage++; return streamMessage(body.model,{type:'tool_use',id:'root_grant',name:client==='pi'?'bash':'Bash',input:{command:'request_access --path '+JSON.stringify(granted)+' --access read --duration session --recursive --reason root-proof',description:'Root fixture explicit grant'}}); }
        assert(restarted,'Old held request reached upstream before exact approved restart');
        if(stage===1){ assert(text.includes('approved-session-grant-pending-restart'),'Resumed request lost the original persisted native tool result'); stage++; return streamMessage(body.model,{type:'tool_use',id:'root_read',name:client==='pi'?'read':'Read',input:client==='pi'?{path:granted+'/value.txt'}:{file_path:granted+'/value.txt'}});}
        assert(text.includes('ROOT_GRANTED_CONTENT')); process.send({event:'proof',association:actual.association,state:privateState});
        return streamMessage(body.model,{type:'text',text:'ROOT_FLOW_DONE'});
      } catch(error) { process.send({event:'fixture-failure',message:String(error)}); throw error; } };
      const {createRuntime}=await import(lib+'/host-ui/runtime.ts'); const {runCLI}=await import(lib+'/cli.ts');
      const code=await runCLI([client],createRuntime(${JSON.stringify(options)}));
      assert.equal(fs.readFileSync('/proc/'+process.pid+'/task/'+process.pid+'/children','utf8').trim(),'','Root returned before all owned host children were reaped');
      process.send({event:'closed',code}); process.exit(code);
    `;
      const proved = completion<{
        state: string;
        association: { wrapperID: string };
      }>();
      let exitConfirmed = false;
      let text = "",
        diagnostics = "",
        started = false,
        proof:
          | { state: string; association: { wrapperID: string } }
          | undefined;
      const rendered = completion<void>();
      let child: Bun.Subprocess<"pipe", "pipe", "pipe">;
      const operator = async (message: any) => {
        if (process.env.AGENT_SAFE_TEST_TRACE)
          console.error(`Root ${client}: ${message.event}`);
        if (message.event === "fixture-failure") throw Error(message.message);
        if (message.event === "workspace-trust") {
          child.stdin.write("\r");
          await child.stdin.flush();
        }
        if (message.event === "started") {
          started = true;
        }
        if (message.event === "pending") {
          const [registration] = readHostRegistry(home, process.getuid!());
          const channel = await connectHostRegistration(registration!);
          try {
            const [pending] = await channel.pending();
            expect(pending!.details.target).toBe(granted);
            expect(pending!.durations).toContain("session");
            await channel.decide({
              session: pending!.session,
              id: pending!.id,
              duration: "session",
            });
          } finally {
            await channel.close();
          }
        }
        if (message.event === "ui-ready") {
          child.stdin.write(
            message.continuation
              ? "Continue TARGET_ROOT_CONVERSATION normally\r"
              : "TARGET_ROOT_CONVERSATION\r",
          );
          await child.stdin.flush();
        }
        if (message.event === "proof") {
          proof = message;
          proved.resolve(message);
        }
      };
      child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          `--config=${helper.bunfig}`,
          "-e",
          script,
        ],
        {
          cwd,
          env: {
            HOME: home,
            PATH: process.env.PATH!,
            TERM: "xterm-256color",
            LANG: "C.UTF-8",
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          ipc: (message) => {
            void operator(message).catch(proved.reject);
          },
        },
      );
      const drain = async (
        stream: ReadableStream<Uint8Array>,
        diagnostic: boolean,
      ) => {
        for await (const bytes of stream) {
          const chunk = new TextDecoder().decode(bytes);
          if (diagnostic) diagnostics += chunk;
          else text += chunk;
          if (process.env.AGENT_SAFE_TEST_TRACE)
            fs.writeFileSync(
              path.join(home, "root-public-output.txt"),
              diagnostics + text,
              { mode: 0o600 },
            );
          const plain = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
          if (plain.includes("ROOT_FLOW_DONE")) rendered.resolve();
          if (!exitConfirmed && plain.includes("Press Ctrl-D again to exit")) {
            exitConfirmed = true;
            child.stdin.write("\x04");
            await child.stdin.flush();
          }
        }
      };
      const output = Promise.all([
        drain(child.stdout as ReadableStream<Uint8Array>, false),
        drain(child.stderr as ReadableStream<Uint8Array>, true),
      ]);
      void child.exited.then((code) => {
        if (!proof)
          proved.reject(
            Error(
              `Root fixture exited ${code}: ${(diagnostics + text).slice(-8192)}`,
            ),
          );
        rendered.reject(Error("Root exited before final native TUI rendering"));
      });
      try {
        await Promise.all([proved.promise, rendered.promise]);
        expect(started).toBe(true);
        expect(proof!.association.wrapperID).toMatch(/^[a-f0-9-]{36}$/);
        child.stdin.write("\x04");
        await child.stdin.flush();
        expect(await child.exited).toBe(0);
        await output;
        expect(text + diagnostics).not.toContain(
          "sk-ant-generated-root-fixture-not-real",
        );
        expect(text + diagnostics).not.toContain('"type":"model-request"');
        expect(readHostRegistry(home, process.getuid!())).toEqual([]);
        for (const name of ["runtime-root", "host-tools-root", "host-app-root"])
          expect(fs.existsSync(path.join(proof!.state, name))).toBe(false);
      } finally {
        child.kill("SIGTERM");
        await child.exited;
        await output;
      }
    },
  );
}

function completion<T>() {
  return Promise.withResolvers<T>();
}
test("controller observes before launch and tracks two exact grant transitions instead of returning old exit", async () => {
  const endings = [
    completion<number>(),
    completion<number>(),
    completion<number>(),
  ];
  const runs = endings.map((ending, id) => ({
    id: id + 1,
    completed: ending.promise,
  }));
  const seen: (number | undefined)[] = [];
  let notify: (() => void) | undefined,
    ready = false,
    restarts = 0,
    closed = 0;
  const engine = {
    waitForApprovedRestart(signal?: AbortSignal): Promise<void> {
      if (ready) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
        notify = () => {
          notify = undefined;
          signal?.removeEventListener("abort", abort);
          resolve();
        };
      });
    },
    async launch() {
      expect(notify).toBeDefined();
      ready = true;
      notify!();
      return runs[0]!;
    },
    async restartApproved() {
      ready = false;
      endings[restarts]!.resolve(0);
      restarts++;
      if (restarts === 1)
        ready = true; // A second verified event happens before the controller rearms.
      else endings[2]!.resolve(9);
      return runs[restarts]!;
    },
    async close() {
      closed++;
    },
  };
  expect(await controlSession(engine, (run) => seen.push(run?.id))).toBe(9);
  expect(restarts).toBe(2);
  expect(seen).toEqual([1, undefined, 2, undefined, 3, undefined]);
  expect(closed).toBe(1);
});
test("controller closes the whole session on a failed approved restart", async () => {
  const ending = completion<number>();
  let closed = 0;
  const engine = {
    waitForApprovedRestart: async () => {},
    launch: async () => ({ completed: ending.promise }),
    restartApproved: async () => {
      throw Error("Persisted native result mismatch");
    },
    close: async () => {
      closed++;
      ending.resolve(1);
    },
  };
  await expect(controlSession(engine, () => {})).rejects.toThrow(
    "Persisted native result mismatch",
  );
  expect(closed).toBe(1);
});
test("controller abort during startup stops once and never attaches stale terminal", async () => {
  const signal = new AbortController();
  const reason = Error("fixture interrupt");
  let closed = 0;
  const attached: boolean[] = [];
  const engine = {
    waitForApprovedRestart: async () => {},
    launch: async () => {
      signal.abort(reason);
      return { completed: Promise.resolve(130) };
    },
    restartApproved: async () => {
      throw Error("Must not restart");
    },
    close: async () => {
      closed++;
    },
  };
  await expect(
    controlSession(engine, (run) => attached.push(!!run), signal.signal),
  ).rejects.toThrow("fixture interrupt");
  expect(closed).toBe(1);
  expect(attached).toEqual([false]);
});
