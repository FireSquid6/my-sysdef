import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { CLIRuntime, Check } from "../cli";
import { contains, type Policy } from "../policy";
import { versions } from "../adapters";
import {
  nativeAuthPaths,
  resolveNativeAuth,
  type NativeAuthOptions,
  type NativeAuthPlan,
} from "../auth/native-auth";
import {
  createSession,
  getNativeSessionSupport,
  type ResolvedRuntime,
} from "../session";
import { runLinux, type HostTools, type LinuxSession } from "../linux/runner";
import { startHostApprovalBridge } from "./bridge";
import { openRegisteredApprovals } from "./client";
import { interactiveSession } from "./controller";
import {
  startGithubHost,
  validateGithubNativeSelection,
  githubLaunchPolicy,
} from "./github";
import {
  startBoundedAuthWorker,
  type BoundedAuthWorker,
} from "../opencode-auth/controller";
import type { WorkerConfiguration } from "../opencode-auth/protocol";
import { randomUUID, randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import {
  prepareNativeOpenCode,
  validatePreparedNativeOpenCode,
  nativeOpenCodeApprovalPath,
} from "../opencode-auth/preparation";
import { startAuthfs, type AuthfsHandle } from "../authfs";

export interface RuntimeOptions {
  resolverBinary: string;
  hostToolsPath: string;
  helperRoot: string;
}
interface Tools extends HostTools {
  openssl: string;
  gh: string;
  git: string;
  bun: string;
  nixStore: string;
  authfs?: string;
  authfsOrigin?: unknown;
  opencodeAuthWorker?: string;
  opencodeAuthOrigin?: unknown;
  opencodeAuthRuntime?: string;
  system: string;
  nativeBwrap: {
    required: boolean;
    version: string;
    sha256: string;
    uid: number;
    mode: string;
    platform: string;
    reason: string;
  };
  clients: Record<
    Policy["client"],
    { version: string; binary: string; root: string; origin: unknown }
  >;
  resolverOrigin: unknown;
}
interface Helper {
  binary: string;
  root: string;
  binRoot: string;
  bun: string;
  bunOrigin: unknown;
  bunfig: string;
  storePaths: string[];
}
const storeObject = /^\/nix\/store\/[a-z0-9]{32}-[^/\x00-\x1f]+$/;
const immutable = {
  test(value: string): boolean {
    return (
      typeof value === "string" &&
      path.normalize(value) === value &&
      /^\/nix\/store\/[a-z0-9]{32}-[^/\x00-\x1f]+(?:\/[^\x00-\x1f]*)?$/.test(
        value,
      )
    );
  },
};

export function validateResolvedRuntime(
  result: ResolvedRuntime & {
    helperBinary: string;
    integrationRoot: string;
    helperRoot: string;
    helperBun: string;
    githubRoot?: string;
    githubBinary?: string;
    githubGitRemoteBinary?: string;
    githubGitBinary?: string | null;
  },
  policy: Policy,
  helper: Helper,
  client: Tools["clients"][Policy["client"]],
  state: string,
): void {
  if (
    result.schema !== 1 ||
    result.client !== policy.client ||
    result.version !== versions[policy.client] ||
    result.binary !== client.binary ||
    client.version !== result.version ||
    JSON.stringify(result.attributes) !== JSON.stringify(policy.packages) ||
    result.helperBinary !== helper.binary ||
    result.integrationRoot !== helper.root ||
    result.helperRoot !== helper.binRoot ||
    result.helperBun !== helper.bun
  )
    throw Error(
      "Closure: resolver output does not match immutable selected policy/helper",
    );
  if (
    policy.github.enabled &&
    (!Array.isArray(result.storePaths) ||
      !Array.isArray(result.pathRoots) ||
      !result.githubRoot ||
      !storeObject.test(result.githubRoot) ||
      !result.storePaths.includes(result.githubRoot) ||
      !result.pathRoots.includes(result.githubRoot + "/bin") ||
      result.githubBinary !== result.githubRoot + "/bin/gh" ||
      result.githubGitRemoteBinary !==
        result.githubRoot + "/bin/git-remote-agent-safe" ||
      result.githubGitBinary === undefined ||
      (result.githubGitBinary !== null &&
        !result.storePaths.some(
          (root) => result.githubGitBinary === root + "/bin/git",
        )))
  )
    throw Error(
      "Closure: fixed scoped GitHub helper and explicit selected-profile Git binding required",
    );
  if (
    !Array.isArray(result.storePaths) ||
    !result.storePaths.length ||
    result.storePaths.some(
      (root) => typeof root !== "string" || !storeObject.test(root),
    ) ||
    new Set(result.storePaths).size !== result.storePaths.length ||
    ![
      result.manifestPath,
      client.root,
      helper.root,
      helper.binRoot,
      path.dirname(path.dirname(helper.bun)),
      helper.bunfig,
    ].every((root) => result.storePaths.includes(root)) ||
    !Array.isArray(result.pathRoots) ||
    !result.pathRoots.includes(path.dirname(client.binary)) ||
    !result.pathRoots.includes(helper.binRoot + "/bin") ||
    result.pathRoots.some(
      (entry) => !result.storePaths.some((root) => entry === root + "/bin"),
    ) ||
    result.gcRoot !== path.join(state, "runtime-root")
  )
    throw Error("Closure: exact store roots/PATH and private GC root required");
}
export function immutableStoreRoot(file: string): string {
  if (!immutable.test(file))
    throw Error("Host lifetime roots require an immutable Nix store path");
  return file.match(/^\/nix\/store\/[a-z0-9]{32}-[^/]+/)![0];
}
function readImmutable<T>(file: string): T {
  if (!immutable.test(file))
    throw Error("Packaging: immutable Nix metadata path required");
  const info = fs.statSync(file);
  if (!info.isFile() || info.size > 4 * 1024 * 1024)
    throw Error("Packaging: invalid metadata file");
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}
function privateDirectory(directory: string, uid: number, strict = true): void {
  const info = fs.lstatSync(directory);
  if (
    !info.isDirectory() ||
    info.uid !== uid ||
    fs.realpathSync(directory) !== directory ||
    info.mode & (strict ? 0o077 : 0o022)
  )
    throw Error(
      `State: expected owned ${strict ? "private" : "non-writable-by-others"} canonical directory: ${directory}`,
    );
}
function stateRoot(home: string, uid: number): string {
  privateDirectory(home, uid, false);
  let parent = home;
  for (const name of [".local", "state", "agent-safe"]) {
    parent = path.join(parent, name);
    if (!fs.existsSync(parent)) fs.mkdirSync(parent, { mode: 0o700 });
    privateDirectory(parent, uid, name === "agent-safe");
  }
  return parent;
}
function environment(home: string, uid: number): NodeJS.ProcessEnv {
  return {
    HOME: home,
    LANG: "C.UTF-8",
    PATH: "",
    XDG_RUNTIME_DIR: `/run/user/${uid}`,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
  };
}
async function command(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const child = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "",
    stderr = "",
    bytes = 0;
  const consume = (chunk: Buffer, error: boolean) => {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) {
      child.kill("SIGKILL");
      return;
    }
    if (error) stderr += chunk.toString();
    else stdout += chunk.toString();
  };
  child.stdout.on("data", (chunk) => consume(chunk, false));
  child.stderr.on("data", (chunk) => consume(chunk, true));
  const [code] = await once(child, "close");
  if (code !== 0 || bytes > 16 * 1024 * 1024)
    throw Error(
      `Host prerequisite command failed (${path.basename(binary)}, exit ${code}): ${stderr.slice(0, 4096)}`,
    );
  return stdout.trim();
}
function nativeOptions(policy: Policy, home: string): NativeAuthOptions {
  if (!policy.route)
    throw Error("Auth: configure trusted clients provider/model route");
  if (policy.client === "opencode")
    throw Error(
      "Auth: OpenCode official selected native worker integration is not yet supported",
    );
  return {
    client: policy.client,
    version: versions[policy.client],
    ...nativeAuthPaths(home, policy.client),
    provider: policy.route.provider,
    authSource: policy.route.authSource,
    model: policy.route.model,
    allowedModels: [...policy.route.allowedModels],
    claudeOutsideEnvConfirmed: policy.route.outsideSecurestorageConfirmed,
  };
}
export function validateNativePlan(plan: NativeAuthPlan, policy: Policy): void {
  if (!plan.credentialSchemaVerified || plan.authType === "uninspected")
    throw Error(
      "Auth: selected authentication schema must be privately verified before launch",
    );
  for (const protectedPath of plan.protectedPaths)
    if (
      policy.grants.some(
        (grant) =>
          contains(grant.path, protectedPath) ||
          contains(protectedPath, grant.path),
      )
    )
      throw Error(
        "Auth: a known native backing/control path overlaps a filesystem grant; remove that grant before launch",
      );
  if (policy.route?.authSource === "anthropic_api_key_env") {
    if (
      policy.client === "opencode" ||
      policy.route.provider !== "anthropic" ||
      plan.authSource !== "anthropic_api_key_env" ||
      plan.authType !== "api_key" ||
      plan.enforcementRequired !== "host-env-key-injection" ||
      plan.authMounts.length ||
      plan.authFs ||
      plan.privateAuthLink
    )
      throw Error(
        "Auth: explicit environment route requires host-only injection, no auth filesystem or raw credentials",
      );
    return;
  }
  if (
    plan.authSource === "native_store" &&
    plan.authType !== "oauth" &&
    !(
      plan.authType === "api_key" &&
      policy.client === "pi" &&
      policy.route?.provider === "anthropic" &&
      plan.authFs?.authType === "api_key"
    )
  )
    throw Error(
      "Auth: this stored credential type has no validated mediated adapter yet; no credential-source fallback",
    );
  if (
    plan.authSource !== "native_store" ||
    plan.authMounts.length ||
    plan.enforcementRequired !== "mediated-authfs" ||
    !plan.authFs ||
    (plan.authFs.authType ?? "oauth") !== plan.authType
  )
    throw Error(
      "Auth: validated mediated authfs is required; raw writable auth mounts forbidden",
    );
  const accountHome = path.dirname(path.dirname(path.dirname(policy.config)));
  const controlPaths = [
    path.join(accountHome, ".local/state/agent-safe"),
    path.dirname(policy.config),
  ];
  for (const target of [
    plan.authFs.sourceAuthPath,
    plan.authFs.canonicalMountPath,
  ]) {
    if (
      controlPaths.some(
        (control) => contains(control, target) || contains(target, control),
      )
    )
      throw Error(
        "Auth: credential view must not overlap trusted policy, session registry or control state",
      );
    if (
      policy.grants.some(
        (grant) => contains(grant.path, target) || contains(target, grant.path),
      )
    )
      throw Error(
        "Auth: original credential/control path overlaps a filesystem grant; relocate the project grant before launch",
      );
  }
}
function integrationChecks(policy: Policy): Check[] {
  const support = getNativeSessionSupport(
    policy.client,
    policy.route?.provider ?? "unconfigured",
    policy.route?.authSource ?? "native_store",
  );
  return [
    {
      name: "native session mediation",
      ok: support.ready,
      detail: support.blockers.join("; ") || "Validated native session route",
    },
    ...(policy.github.enabled
      ? [
          {
            name: "scoped GitHub host worker",
            ok: true,
            detail:
              "Native source selection, bounded real-gh credential/account assembly and separate guest lane independently verified. File-token assembly and SecretService component are separate proofs; full OS keyring pipeline is not claimed. Production preflight revalidates actual account/repository and fails without source fallback",
          },
        ]
      : []),
  ];
}
const PROBE = `
const fs = require("node:fs");
const status = fs.readFileSync("/proc/self/status", "utf8");
if (!/NoNewPrivs:\\s+1/.test(status) || !/Seccomp:\\s+2/.test(status) || !/CapEff:\\s+0+\\n/.test(status)) throw Error("seccomp/capability enforcement missing");
try { fs.writeFileSync(process.cwd()+"/readonly", "denied"); throw Error("readonly grant writable"); } catch (error) { if(error.code !== "EROFS" && error.code !== "EACCES") throw error; }
const { dlopen, read } = require("bun:ffi");
const libc = dlopen("libc.so.6", {
  socket: { args:["i32","i32","i32"], returns:"i32" },
  close: { args:["i32"], returns:"i32" },
  __errno_location: { args:[], returns:"ptr" },
});
const unix = libc.symbols.socket(1, 1, 0);
if (unix >= 0) { libc.symbols.close(unix); throw Error("AF_UNIX socket creation was not denied"); }
const errno = read.i32(libc.symbols.__errno_location());
libc.close();
if (errno !== 1 && errno !== 13) throw Error("AF_UNIX unexpected errno: " + errno);
const routes = fs.readFileSync("/proc/net/route", "utf8").trim().split("\\n").slice(1);
if (routes.some(line => line.trim() && line.split(/\\s+/)[0] !== "lo")) throw Error("Non-loopback route exposed");
const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch(){return new Response("private-loopback");}});
try { if(await (await fetch("http://127.0.0.1:"+server.port)).text() !== "private-loopback") throw Error("loopback probe failed"); }
finally { server.stop(true); }
console.log("AGENT_SAFE_DOCTOR_ENFORCED");
`;

/** Called only by the immutable generated entrypoint; options never come from flags/env. */
export function createRuntime(options: RuntimeOptions): CLIRuntime {
  for (const file of [
    options.resolverBinary,
    options.hostToolsPath,
    options.helperRoot,
  ])
    if (!immutable.test(file))
      throw Error("Packaging: fixed immutable runtime paths required");
  const user = os.userInfo();
  const home = user.homedir,
    uid = user.uid;
  const tools = readImmutable<Tools>(options.hostToolsPath);
  const helper = readImmutable<Helper>(
    path.join(options.helperRoot, "helper.json"),
  );
  const env = environment(home, uid);
  const hostToolsRoot = immutableStoreRoot(options.hostToolsPath);
  const hostAppRoot = immutable.test(import.meta.dir)
    ? immutableStoreRoot(import.meta.dir)
    : null;
  const pinHostRuntime = async (state: string, production: boolean) => {
    if (production && !hostAppRoot)
      throw Error(
        "Host lifetime: production launch requires the immutable packaged app, not checkout source",
      );
    const roots: [string, string][] = [["host-tools-root", hostToolsRoot]];
    if (hostAppRoot) roots.push(["host-app-root", hostAppRoot]);
    for (const [name, root] of roots) {
      const link = path.join(state, name);
      await command(
        tools.nixStore,
        ["--add-root", link, "--indirect", "--realise", root],
        env,
      );
      if (
        !fs.lstatSync(link).isSymbolicLink() ||
        fs.realpathSync(link) !== root
      )
        throw Error(
          "Host lifetime: failed to retain the exact immutable helper/app root",
        );
    }
  };
  const opencodeRuntime = () => {
    if (!tools.opencodeAuthRuntime || !tools.opencodeAuthWorker)
      throw Error(
        "OpenCode: immutable production auth worker metadata required",
      );
    const manifest = readImmutable<{
      schema: number;
      kind: string;
      bun: string;
      bunfig: string;
      workerBinary: string;
      bootstrap: string;
      controller: string;
    }>(tools.opencodeAuthRuntime);
    const root = immutableStoreRoot(tools.opencodeAuthWorker);
    if (
      manifest.schema !== 1 ||
      manifest.kind !== "production" ||
      manifest.workerBinary !== tools.opencodeAuthWorker ||
      manifest.bunfig !==
        root + "/share/agent-safe-opencode-auth/bunfig.toml" ||
      manifest.bootstrap !== root + "/lib/opencode-auth/supervisor.py" ||
      manifest.controller !== root + "/lib/opencode-auth/controller.ts"
    )
      throw Error(
        "OpenCode: fixed production runtime provenance mismatch; no fixture or module-path fallback",
      );
    for (const file of [
      manifest.bun,
      manifest.bunfig,
      manifest.workerBinary,
      manifest.bootstrap,
      manifest.controller,
    ])
      if (
        !immutable.test(file) ||
        !immutable.test(fs.realpathSync(file)) ||
        !fs.statSync(file).isFile()
      )
        throw Error(
          "OpenCode: immutable production worker dependency required",
        );
    return manifest;
  };
  const startOpencode = async (policy: Policy, state: string) => {
    const provider = policy.route?.provider;
    if (
      (provider !== "anthropic" && provider !== "openai") ||
      policy.route?.authSource !== "native_store"
    )
      throw Error(
        "OpenCode: only independently verified native Anthropic/OpenAI methods are supported",
      );
    const approved = await validatePreparedNativeOpenCode({
      accountHome: home,
      env: process.env,
    });
    const metadata = opencodeRuntime();
    const control = path.join(state, "auth-worker");
    fs.mkdirSync(control, { mode: 0o700 });
    const roots = {
      data: approved.data,
      state: approved.state,
    } as WorkerConfiguration["roots"];
    for (const name of [
      "home",
      "cache",
      "config",
      "tmp",
      "bin",
      "log",
      "repos",
    ] as const) {
      roots[name] = path.join(control, name);
      fs.mkdirSync(roots[name], { mode: 0o700 });
    }
    return startBoundedAuthWorker(
      {
        state: control,
        config: {
          roots,
          database: approved.database,
          provider,
          models: [...policy.route.allowedModels],
          sessionID: randomUUID(),
          scopeToken: randomBytes(32).toString("hex"),
          preparedNativeIdentity: true,
          expectedCredentialID: null,
          expectedMethod: null,
          guestDirectory: path.join(state, "data"),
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
  };
  const resolve = async (
    policy: Policy,
    state: string,
  ): Promise<ResolvedRuntime> => {
    const result = JSON.parse(
      await command(
        options.resolverBinary,
        [
          "--client",
          policy.client,
          "--packages-json",
          JSON.stringify(policy.packages),
          "--session-root",
          state,
          ...(policy.github.enabled ? ["--github"] : []),
        ],
        env,
      ),
    );
    validateResolvedRuntime(
      result,
      policy,
      helper,
      tools.clients[policy.client],
      state,
    );
    const actual = (
      await command(
        tools.nixStore,
        ["--query", "--requisites", result.manifestPath],
        env,
      )
    )
      .split(/\s+/)
      .sort();
    if (
      JSON.stringify(actual) !==
        JSON.stringify([...result.storePaths].sort()) ||
      fs.realpathSync(result.gcRoot) !== result.manifestPath
    )
      throw Error(
        "Closure: registered manifest root or actual recursive closure mismatch",
      );
    return result;
  };
  const check = async (
    checks: Check[],
    name: string,
    operation: () => Promise<string>,
  ) => {
    try {
      checks.push({ name, ok: true, detail: await operation() });
    } catch (error) {
      checks.push({
        name,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const validateTools = async () => {
    for (const binary of [
      options.resolverBinary,
      tools.python,
      tools.openssl,
      tools.bun,
      tools.nixStore,
      tools.systemctl,
      tools.systemdRun,
      helper.bun,
    ]) {
      if (!immutable.test(binary))
        throw Error("Packaging: host tool outside immutable closure");
      fs.accessSync(binary, fs.constants.X_OK);
    }
    if (
      !immutable.test(helper.bunfig) ||
      !helper.storePaths.includes(helper.bunfig) ||
      fs.readFileSync(helper.bunfig, "utf8").trim() !== ""
    )
      throw Error(
        "Packaging: explicit immutable empty Bun configuration is required for the doctor probe",
      );
    const native = tools.nativeBwrap;
    const info = fs.lstatSync(tools.bwrap);
    if (
      tools.bwrap !== "/usr/bin/bwrap" ||
      !native?.required ||
      !info.isFile() ||
      info.uid !== native.uid ||
      (info.mode & 0o7777).toString(8).padStart(4, "0") !== native.mode ||
      native.platform !== tools.system ||
      createHash("sha256")
        .update(fs.readFileSync(tools.bwrap))
        .digest("hex") !== native.sha256
    )
      throw Error(
        "Boundary: install the validated distribution-owned AppArmor-integrated Bubblewrap helper/profile; no Nix-path or unconfined fallback",
      );
    const version = await command(tools.bwrap, ["--version"], env);
    if (version !== native.version)
      throw Error(
        "Boundary: distribution Bubblewrap version differs from validated host prerequisite",
      );
    return `${tools.bwrap}: ${version}; integrity verified; namespace probe still required`;
  };
  return {
    platform: process.platform,
    account: { home, uid },
    cwd: () => process.cwd(),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    inspect: async (policy) => ({
      status: "integration in development; native support gates apply",
      client: tools.clients[policy.client],
      hostLifetime: {
        toolsRoot: hostToolsRoot,
        appRoot: hostAppRoot,
        rooted: false,
        reason:
          "Explain creates no GC roots. Active sessions retain separate private host roots; these never enter the guest closure.",
      },
      brokerProtection: policy.github.enabled
        ? {
            default: "live remote HEAD/default; unknown blocks writes",
            extraProtectedBranches: [
              ...((policy.github.extra_protected_branches ?? []) as string[]),
            ],
            serverRulesetDiscovery: false,
          }
        : undefined,
      profileSource: tools.resolverOrigin,
      helper: { ...helper, metadataRoot: options.helperRoot },
      profileClosure: {
        resolved: false,
        roots: null,
        attributes: policy.packages,
        reason:
          "Requires resolver build/GC root; explain creates no session or root",
      },
      enforcement: {
        platform: tools.system,
        bwrap: tools.bwrap,
        nativeBwrap: tools.nativeBwrap,
      },
      network: {
        direct: "denied; private namespace loopback only",
        model: {
          active: false,
          reason:
            "Explain starts no session. Fixed routes require engine/source/enforcement checks; refresh requires native OAuth validation",
          provider: policy.route?.provider ?? null,
          fixedCandidateRoutes:
            !policy.route || policy.route.provider === "openai"
              ? []
              : policy.route.provider === "openai-codex"
                ? [
                    "chatgpt.com/backend-api/codex/responses",
                    "auth.openai.com/oauth/token",
                  ]
                : [
                    "api.anthropic.com/v1/messages",
                    "api.anthropic.com/v1/messages?beta=true",
                    ...(policy.route.authSource === "native_store"
                      ? ["platform.claude.com/v1/oauth/token"]
                      : []),
                  ],
          nativeMethod:
            policy.route?.provider === "openai"
              ? "uninspected; official OpenCode worker must select and validate exact native method/route"
              : null,
        },
        access:
          "separate request-only anonymous lane/private loopback, not host authority",
      },
      auth: {
        credentialContentsRead: false,
        source: policy.route?.authSource ?? "native_store",
        sourceChoice: "trusted OS-account clients table only",
        paths:
          policy.route?.authSource === "anthropic_api_key_env"
            ? {
                environment: "ANTHROPIC_API_KEY",
                valueRead: false,
                nativeAuthMounts: false,
              }
            : policy.client === "opencode"
              ? {
                  worker:
                    "unsupported until official native auth/service integration is verified",
                }
              : nativeAuthPaths(home, policy.client),
        helper:
          policy.client === "opencode"
            ? {
                binary: tools.opencodeAuthWorker ?? null,
                origin: tools.opencodeAuthOrigin ?? null,
                runtimeManifest: tools.opencodeAuthRuntime ?? null,
                runtimePresent:
                  !!tools.opencodeAuthRuntime &&
                  immutable.test(tools.opencodeAuthRuntime) &&
                  fs.existsSync(tools.opencodeAuthRuntime),
                execution:
                  "host-only official selected-native auth worker; shared native DB/state locks, no guest DB/service access",
                engineIntegration: "not enabled until verified",
              }
            : policy.route?.authSource === "anthropic_api_key_env"
              ? null
              : {
                  binary: tools.authfs ?? null,
                  origin: tools.authfsOrigin ?? null,
                  execution:
                    "host-only mediated view; never part of the guest tool closure",
                  limits: {
                    cpu_percent: 50,
                    memory_max: "256M",
                    memory_swap_max: "0",
                    tasks_max: 16,
                  },
                },
        canonicalSource: null,
        canonicalSourceReason:
          "Resolved only by private auth prerequisite inspection; explain reads no credentials",
        outsideSecurestorageConfirmed:
          policy.route?.outsideSecurestorageConfirmed ?? false,
        exception:
          policy.client === "opencode"
            ? "requires the validated official selected-native host worker with shared original DB/state locks; no host DB or execution service in guest"
            : policy.route?.authSource === "anthropic_api_key_env"
              ? "existing key remains host-only; guest gets a fixed placeholder, fixed Anthropic messages routes only, no refresh or arbitrary env/URL"
              : "requires mediated selected credentials and canonical native locks; tools can read selected tokens and refresh-field changes affect outside login; no raw writable auth/config or unrelated providers",
        engineSupported: getNativeSessionSupport(
          policy.client,
          policy.route?.provider ?? "unconfigured",
          policy.route?.authSource ?? "native_store",
        ).ready,
        sourceValidated: false,
      },
      hostApprovals: {
        registry: path.join(home, ".local/state/agent-safe/control"),
        access:
          "host-only private capability + kernel SO_PEERCRED UID/pidfd; never guest pipes or sockets",
        permissions: "directories 0700; registry/socket 0600",
        credentialRead: false,
        note: "Explain does not open the registry or read per-session capabilities",
      },
      limits: policy.limits.linux_hard,
      hostServiceException:
        "Trusted model forwarder and approval service run outside the guest cgroup, with fixed operations and bounded protocol queues/bytes; mediated authfs has its separately verified limits above. No host executable/service/socket is thereby granted to ordinary tools.",
      gates: integrationChecks(policy),
    }),
    doctor: async (policy) => {
      const checks: Check[] = [
        {
          name: "profile platform/capabilities",
          ok:
            (!policy.platforms.length ||
              policy.platforms.includes(tools.system)) &&
            !policy.capabilities.length,
          detail: `${tools.system}; only Linux package profiles without native host capabilities are supported`,
        },
      ];
      await check(
        checks,
        "immutable tools and native security integration",
        validateTools,
      );
      await check(
        checks,
        "host approval peer-binding prerequisites",
        async () => {
          await command(
            tools.python,
            [
              "-I",
              "-S",
              "-c",
              "import os,socket; fd=os.pidfd_open(os.getpid()); os.close(fd); assert hasattr(socket,'SO_PEERCRED')",
            ],
            env,
          );
          return "Kernel peer credentials and live pidfd support verified; registry remains host-only";
        },
      );
      if (policy.github.enabled)
        await check(
          checks,
          "native GitHub source selection (no credential read)",
          async () => {
            validateGithubNativeSelection(home, process.env);
            githubLaunchPolicy(policy);
            return "Fixed account-home native gh and canonical host-only user bus; OS keyring acceptance remains separately unverified";
          },
        );
      if (policy.client === "opencode")
        await check(
          checks,
          "named outside OpenCode setup approval (metadata only)",
          async () => {
            const identity = await validatePreparedNativeOpenCode({
              accountHome: home,
              env: process.env,
            });
            return `Approved default native identity: ${JSON.stringify(identity)}; full worker/native acceptance remains separate`;
          },
        );
      await check(
        checks,
        "native auth prerequisites (private schema; no secret disclosure)",
        async () => {
          if (policy.client === "opencode") {
            await validatePreparedNativeOpenCode({
              accountHome: home,
              env: process.env,
            });
            const metadata = opencodeRuntime();
            return `Named native identity and fixed production worker metadata verified: ${metadata.workerBinary}; selected credential/method is revalidated only by bounded native preflight, not SDK startup in doctor`;
          }
          const plan = await resolveNativeAuth(nativeOptions(policy, home));
          validateNativePlan(plan, policy);
          if (plan.enforcementRequired === "mediated-authfs") {
            if (!tools.authfs || !immutable.test(tools.authfs))
              throw Error(
                "Auth: install the packaged mediated authfs host helper; no raw credential fallback",
              );
            await command(tools.authfs, ["--doctor"], env);
          }
          return `${plan.authType}; selected source schema verified; ${plan.authSource === "anthropic_api_key_env" ? "host-only injection acceptance" : "mediated view/shared-lock acceptance"} still required`;
        },
      );
      if (
        checks.every(
          (check) =>
            check.ok ||
            check.name ===
              "native auth prerequisites (private schema; no secret disclosure)",
        )
      )
        await check(
          checks,
          "audited profile closure and actual enforced probe",
          async () => {
            const state = fs.mkdtempSync(
              path.join(stateRoot(home, uid), "doctor-"),
            );
            let area: string | undefined;
            let boundary: LinuxSession | undefined;
            try {
              area = fs.mkdtempSync(
                path.join(
                  fs.realpathSync(os.tmpdir()),
                  "agent-safe-doctor-grant-",
                ),
              );
              await pinHostRuntime(state, false);
              await resolve(policy, state);
              let output = "";
              boundary = await runLinux(
                {
                  grants: [{ path: area, mode: "ro" }],
                  closure: helper.storePaths,
                  path: [path.dirname(helper.bun)],
                  argv: [
                    helper.bun,
                    "--no-env-file",
                    `--config=${helper.bunfig}`,
                    "-e",
                    PROBE,
                  ],
                  cwd: area,
                  state,
                  limits: policy.limits.linux_hard,
                },
                tools,
              );
              const capture = (data: Buffer) => {
                if (output.length < 65536) output += data.toString();
              };
              boundary.process.stdout.on("data", capture);
              boundary.process.stderr.on("data", capture);
              await boundary.enforced;
              const code = await boundary.exited;
              if (code !== 0 || !output.includes("AGENT_SAFE_DOCTOR_ENFORCED"))
                throw Error(
                  `Boundary probe failed (exit ${code}): ${JSON.stringify(output.slice(0, 4096))}. Verify distribution AppArmor profile, namespace loopback, seccomp and systemd controller delegation`,
                );
              return "Actual empty namespace, readonly bind, AF_UNIX denial, private loopback, seccomp/capabilities and effective cgroup readback passed; no client started";
            } finally {
              if (boundary) await boundary.stop();
              fs.rmSync(state, { recursive: true, force: true });
              if (area) fs.rmSync(area, { recursive: true, force: true });
            }
          },
        );
      return [...checks, ...integrationChecks(policy)];
    },
    launch: async (policy) => {
      const blockers = integrationChecks(policy).filter((check) => !check.ok);
      if (blockers.length)
        throw Error(
          `Native launch: ${blockers.map((check) => check.detail).join("; ")}`,
        );
      const native =
        policy.client === "opencode"
          ? undefined
          : await resolveNativeAuth(nativeOptions(policy, home));
      if (native) validateNativePlan(native, policy);
      else
        await validatePreparedNativeOpenCode({
          accountHome: home,
          env: process.env,
        });
      const state = fs.mkdtempSync(path.join(stateRoot(home, uid), "session-"));
      let session: ReturnType<typeof createSession> | undefined;
      let bridge:
        | Awaited<ReturnType<typeof startHostApprovalBridge>>
        | undefined;
      let infrastructureFailure: Error | undefined;
      let githubHost: Awaited<ReturnType<typeof startGithubHost>> | undefined;
      let pendingWorker: BoundedAuthWorker | undefined;
      let pendingView: AuthfsHandle | undefined;
      let retainState = false;
      try {
        await pinHostRuntime(state, true);
        const runtime = await resolve(policy, state);
        const mintTls = async (name: string, hosts: string) => {
          const keyPath = path.join(state, name + ".key"),
            certPath = path.join(state, name + ".crt");
          await command(
            tools.openssl,
            [
              "req",
              "-x509",
              "-newkey",
              "rsa:2048",
              "-nodes",
              "-keyout",
              keyPath,
              "-out",
              certPath,
              "-subj",
              "/CN=agent-safe relay",
              "-days",
              "1",
              "-addext",
              "subjectAltName=" + hosts,
            ],
            env,
          );
          return {
            key: fs.readFileSync(keyPath, "utf8"),
            cert: fs.readFileSync(certPath, "utf8"),
            caFile: certPath,
          };
        };
        const modelTls = await mintTls(
          "relay",
          "DNS:api.anthropic.com,DNS:platform.claude.com,DNS:chatgpt.com,DNS:auth.openai.com,DNS:api.openai.com",
        );
        const registerBridge = async (
          capabilities?: Awaited<
            ReturnType<typeof startGithubHost>
          >["capabilities"],
        ) =>
          startHostApprovalBridge({
            home,
            uid,
            session: session!.association.wrapperID,
            client: policy.client,
            project: policy.project,
            grants: policy.grants,
            python: tools.python,
            files: session!.approvals!,
            capabilities,
            failed: async (error) => {
              infrastructureFailure = error;
              await session!.close();
            },
          });
        if (policy.client === "opencode")
          pendingWorker = await startOpencode(policy, state);
        if (native?.enforcementRequired === "mediated-authfs") {
          if (
            !tools.authfs ||
            !immutable.test(tools.authfs) ||
            !native.authFs ||
            (native.authFs.authType ?? "oauth") !== native.authType
          )
            throw Error(
              "Auth: no validated mediated native credential plan/helper for this route; no fallback",
            );
          const provider = native.authFs.provider;
          if (provider !== "anthropic" && provider !== "openai-codex")
            throw Error("Auth: unsupported mediated provider");
          retainState = true;
          try {
            pendingView = await startAuthfs({
              client: native.authFs.client,
              authType: native.authFs.authType ?? "oauth",
              binary: tools.authfs,
              sourceAuthPath: native.authFs.sourceAuthPath,
              provider,
              stagingParent: state,
              tools,
            });
          } catch (error) {
            throw Error(
              `Authfs setup failed; private state retained for repair at ${state}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        session = createSession({
          github: policy.github.enabled
            ? async (association, signal) => {
                if (
                  !session?.approvals ||
                  githubHost ||
                  association.wrapperID !== session.association.wrapperID
                )
                  throw Error(
                    "GitHub: factory association/authority is not the exact owning session",
                  );
                const tls = await mintTls("github-relay", "DNS:api.github.com");
                githubHost = await startGithubHost({
                  policy,
                  session: association.wrapperID,
                  home,
                  uid,
                  outsideEnv: process.env,
                  tools: {
                    bun: helper.bun,
                    python: tools.python,
                    gh: tools.gh,
                    git: tools.git,
                    systemdRun: tools.systemdRun,
                    systemctl: tools.systemctl,
                  },
                  tls: { key: tls.key, cert: tls.cert, ca: tls.caFile },
                  signal,
                });
                bridge = await registerBridge(githubHost.capabilities);
                return githubHost;
              }
            : undefined,
          authWorker: pendingWorker,
          authView: pendingView,
          policy,
          runtime,
          helper: {
            binary: helper.binary,
            storePaths: runtime.storePaths,
            gcRoot: runtime.gcRoot,
          },
          tools,
          state,
          access: {
            home,
            now: () => performance.now(),
            protectedPaths:
              native?.protectedPaths ?? pendingWorker!.ready.protectedPaths,
          },
          onRefusal: (reason) => {
            process.stderr.write(
              `Model relay refused: ${JSON.stringify(reason)}\n`,
            );
          },
          auth: native
            ? {
                kind: "native",
                provider: policy.route!.provider,
                model: policy.route!.model,
                plan: native,
              }
            : {
                kind: "native-worker",
                provider: pendingWorker!.ready.provider,
                model: policy.route!.model,
              },
          tls: {
            key: modelTls.key,
            cert: modelTls.cert,
            ca: modelTls.cert,
          },
        });
        pendingWorker = undefined;
        pendingView = undefined; // A successfully constructed engine owns the mediated view/worker.
        if (!session.approvals)
          throw Error(
            "Host approval authority missing from the shared session engine",
          );
        if (!policy.github.enabled) bridge = await registerBridge();
        try {
          const code = await interactiveSession(session);
          if (infrastructureFailure) throw infrastructureFailure;
          return code;
        } catch (error) {
          throw infrastructureFailure ?? error;
        }
      } finally {
        try {
          if (bridge) await bridge.close();
        } finally {
          if (session) {
            await session.close();
            retainState = false;
          } else if (pendingView) {
            await pendingView.close();
            retainState = false;
          }
          if (pendingWorker) await pendingWorker.close();
          if (githubHost) await githubHost.close();
        }
        if (!retainState)
          for (const name of [
            "runtime-root",
            "host-tools-root",
            "host-app-root",
            "relay.key",
            "relay.crt",
            "github-relay.key",
            "github-relay.crt",
            "config",
          ])
            fs.rmSync(path.join(state, name), { recursive: true, force: true });
        // Retained private transcript data is history, never a registry entry or authorization to resume.
      }
    },
    approvals: () => openRegisteredApprovals(home, uid),
    prepareOpencode: async () => {
      if (!process.stdin.isTTY || !process.stdout.isTTY)
        throw Error(
          "OpenCode preparation requires an explicit host TTY confirmation; no metadata changed",
        );
      const context = { accountHome: home, env: process.env };
      const marker = nativeOpenCodeApprovalPath(context);
      process.stdout.write(
        `Attest outside OpenCode 2.2.5 is already prepared, ALL outside clients are stopped, and outside XDG/database locations are the defaults.\nDatabase: ${JSON.stringify(path.join(home, ".local/share/opencode/opencode.db"))}\nShared native state: ${JSON.stringify(path.join(home, ".local/state/opencode"))}\nThis writes ONLY a private approval marker, not SQLite, tokens, migrations or login state.\n`,
      );
      const phrase = "PREPARE OPENCODE 2.2.5 DEFAULTS STOPPED";
      const input = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        if (
          (await input.question(
            `Type ${JSON.stringify(phrase)} to confirm; anything else denies: `,
          )) !== phrase
        )
          throw Error("OpenCode preparation denied; no metadata changed");
        const identity = await prepareNativeOpenCode({
          ...context,
          allOutsideClientsStopped: true,
          confirmedVersion: "2.2.5",
          confirmedDefaultLocations: true,
        });
        process.stdout.write(
          JSON.stringify({
            prepared: true,
            marker,
            identity,
            launchReady: false,
            reason:
              "Native worker/full pipeline acceptance remains a separate gate",
          }) + "\n",
        );
        return 0;
      } finally {
        input.close();
      }
    },
  };
}
