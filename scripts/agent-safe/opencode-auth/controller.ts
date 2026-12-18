import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPipeForwarder } from "../auth/pipe-transport.ts";
import type { ModelRequest } from "../auth/transport.ts";
import {
  validatePreparedNativeOpenCode,
  nativeOpenCodeApprovalPath,
} from "./preparation.ts";
import {
  allowedOperations,
  limits as wireLimits,
  validateOperation,
  supportedMethods,
  type AuthRequest,
  type WorkerConfiguration,
  type SupportedMethod,
  type AuthOperation,
} from "./protocol.ts";
export interface AuthResourceLimits {
  cpu_quota_percent: number;
  memory_max: string;
  memory_swap_max: string;
  tasks_max: number;
}

export const DEFAULT_AUTH_LIMITS: Readonly<AuthResourceLimits> = Object.freeze({
  cpu_quota_percent: 100,
  memory_max: "1G",
  memory_swap_max: "0",
  tasks_max: 64,
});
export interface AuthWorkerTools {
  python: string;
  systemdRun: string;
  systemctl: string;
  bun: string;
  bunfig: string;
  workerBinary: string;
}
export interface AuthWorkerOptions {
  state: string;
  config: WorkerConfiguration;
  limits?: AuthResourceLimits;
  signal?: AbortSignal;
}
export interface AuthWorkerReady {
  provider: "openai" | "anthropic";
  credentialID: string;
  method: SupportedMethod;
  operation: AuthOperation;
  guestPrepared: boolean;
  guestDirectory: string | null;
  pid: number;
  effective: Record<string, string>;
  protectedPaths: readonly string[];
}
declare const workerBrand: unique symbol;
export interface BoundedAuthWorker {
  readonly [workerBrand]: true;
  readonly unit: string;
  readonly ready: AuthWorkerReady;
  readonly exited: Promise<number>;
  request(input: AuthRequest): Promise<Response>;
  forward(input: ModelRequest): Promise<Response>;
  close(): Promise<void>;
}
const live = new WeakSet<object>();
export function isBoundedAuthWorker(
  value: unknown,
): value is BoundedAuthWorker {
  return !!value && typeof value === "object" && live.has(value);
}

function hostEnvironment(): NodeJS.ProcessEnv {
  const runtime = `/run/user/${process.getuid!()}`;
  return {
    HOME: os.userInfo().homedir,
    PATH: "",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PYTHONNOUSERSITE: "1",
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
}
function unitName(state: string) {
  const info = fs.lstatSync(state);
  if (
    fs.realpathSync(state) !== state ||
    !info.isDirectory() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o777) !== 0o700
  )
    throw new Error(
      "Auth controller state must be canonical, private and user-owned",
    );
  return `agent-safe-opencode-auth-${createHash("sha256").update(state).digest("hex").slice(0, 32)}.service`;
}
function protectedIdentity(config: WorkerConfiguration): readonly string[] {
  const database = fs.lstatSync(config.database);
  if (
    fs.realpathSync(config.database) !== config.database ||
    !database.isFile() ||
    database.uid !== process.getuid!() ||
    database.nlink !== 1 ||
    (database.mode & 0o777) !== 0o600
  )
    throw new Error("Prepared canonical native database required");
  const paths = [
    ...new Set([
      config.database,
      path.dirname(config.database),
      config.roots.data,
      config.roots.config,
      config.roots.state,
    ]),
  ];
  const broad = new Set([
    "/",
    os.userInfo().homedir,
    os.tmpdir(),
    "/tmp",
    "/home",
    "/etc",
    "/run",
    "/var",
    "/usr",
    "/nix",
  ]);
  for (const value of paths) {
    if (broad.has(value) || fs.realpathSync(value) !== value)
      throw new Error("Dedicated native auth identity required");
    const info = fs.lstatSync(value);
    if (
      info.uid !== process.getuid!() ||
      (value !== config.database && !info.isDirectory()) ||
      info.mode & 0o022
    )
      throw new Error(
        "Native auth identity must be launcher-owned and non-group-writable",
      );
  }
  return Object.freeze(paths);
}
function runtime(tools: AuthWorkerTools, fixture: boolean) {
  for (const binary of Object.values(tools))
    if (!binary.startsWith("/nix/store/") || !fs.existsSync(binary))
      throw new Error("Pinned auth tools required");
  const root = path.dirname(path.dirname(tools.workerBinary));
  if (
    tools.workerBinary !==
    path.join(root, "bin/agent-safe-opencode-auth-worker")
  )
    throw new Error("Fixed auth worker required");
  const manifest = JSON.parse(
    fs.readFileSync(
      path.join(root, "share/agent-safe-opencode-auth/runtime.json"),
      "utf8",
    ),
  );
  if (
    manifest.schema !== 1 ||
    manifest.kind !== (fixture ? "fixture" : "production") ||
    manifest.workerBinary !== tools.workerBinary ||
    manifest.bun !== tools.bun ||
    manifest.bunfig !== tools.bunfig ||
    manifest.bootstrap !== path.join(root, "lib/opencode-auth/supervisor.py")
  )
    throw new Error("Auth runtime provenance mismatch");
  return manifest as { bootstrap: string };
}
async function command(
  tools: AuthWorkerTools,
  args: string[],
  timeout = 15_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(tools.systemctl, args, {
      env: hostEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let bytes = 0;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Auth service control expired"));
    }, timeout);
    child.stdout.on("data", (data) => {
      bytes += data.length;
      if (bytes > 65536) {
        child.kill("SIGKILL");
        reject(new Error("Auth control output limit"));
      } else output += data;
    });
    child.stderr.resume();
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output.trim());
      else reject(new Error("Auth service control failed"));
    });
  });
}
async function stop(tools: AuthWorkerTools, unit: string, wait = false) {
  const loaded = await command(tools, [
    "--user",
    "show",
    unit,
    "--property=LoadState",
    "--value",
  ]);
  if (loaded !== "not-found") {
    try {
      await command(
        tools,
        ["--user", ...(wait ? [] : ["--no-block"]), "stop", unit],
        wait ? 370_000 : 15_000,
      );
    } catch {
      if (
        (await command(tools, [
          "--user",
          "show",
          unit,
          "--property=LoadState",
          "--value",
        ])) !== "not-found"
      )
        throw new Error("Auth unit cleanup failed");
    }
  }
}

async function start(
  options: AuthWorkerOptions,
  tools: AuthWorkerTools,
  fixture: boolean,
): Promise<BoundedAuthWorker> {
  options.signal?.throwIfAborted();
  const artifact = runtime(tools, fixture);
  const unit = unitName(options.state);
  if (fixture) {
    const generated = path.dirname(options.config.roots.home);
    if (
      !path.basename(generated).startsWith("agent-safe-oc-bounded-") ||
      !options.state.startsWith(generated + "/") ||
      !options.config.database.startsWith(generated + "/")
    )
      throw new Error("Generated fixture identity required");
  }
  const limits = { ...(options.limits ?? DEFAULT_AUTH_LIMITS) };
  if (
    !Number.isSafeInteger(limits.cpu_quota_percent) ||
    limits.cpu_quota_percent <= 0 ||
    !Number.isSafeInteger(limits.tasks_max) ||
    limits.tasks_max <= 0 ||
    !/^[1-9][0-9]*[KMGT]?$/.test(limits.memory_max) ||
    !/^(0|[1-9][0-9]*[KMGT]?)$/.test(limits.memory_swap_max)
  )
    throw new Error("Finite auth resource limits required");
  const config = JSON.parse(
    JSON.stringify(options.config),
  ) as WorkerConfiguration;
  const approvalPaths: string[] = [];
  if (!fixture) {
    const context = { accountHome: os.userInfo().homedir, env: process.env };
    const approved = await validatePreparedNativeOpenCode(context);
    if (
      config.database !== approved.database ||
      config.roots.data !== approved.data ||
      config.roots.state !== approved.state ||
      config.preparedNativeIdentity !== true
    )
      throw new Error("Worker identity differs from approved native defaults");
    approvalPaths.push(path.dirname(nativeOpenCodeApprovalPath(context)));
  }
  const protectedPaths = Object.freeze([
    ...protectedIdentity(config),
    ...approvalPaths,
  ]);
  const configBytes = JSON.stringify(config);
  if (Buffer.byteLength(configBytes) > 65536)
    throw new Error("Auth configuration limit");
  await stop(tools, unit, true);
  options.signal?.throwIfAborted();
  const args = [
    "--user",
    "--quiet",
    "--wait",
    "--pipe",
    "--collect",
    `--unit=${unit}`,
    "--service-type=exec",
    "--property=KillMode=control-group",
    "--property=SendSIGKILL=yes",
    "--property=TimeoutStopSec=6min",
    "--property=Restart=no",
    "--property=NoNewPrivileges=yes",
    "--property=OOMPolicy=stop",
    `--property=CPUQuota=${limits.cpu_quota_percent}%`,
    "--property=CPUQuotaPeriodSec=100ms",
    `--property=MemoryMax=${limits.memory_max}`,
    `--property=MemorySwapMax=${limits.memory_swap_max}`,
    `--property=TasksMax=${limits.tasks_max}`,
    "--property=UnsetEnvironment=LD_PRELOAD LD_LIBRARY_PATH BASH_ENV ENV PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONINSPECT PYTHONUSERBASE BUN_OPTIONS NODE_OPTIONS HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS SSL_CERT_FILE SSL_CERT_DIR",
    tools.python,
    "-I",
    "-S",
    artifact.bootstrap,
  ];
  const child = spawn(tools.systemdRun, args, {
    env: hostEnvironment(),
    cwd: "/",
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {
    rejectReady(new Error("Auth lease channel failed"));
    cancel();
  });
  let closed = false;
  let closing: Promise<void> | undefined;
  let handle: BoundedAuthWorker | undefined;
  let forwarder: ReturnType<typeof createPipeForwarder> | undefined;
  let effective: Record<string, string> | undefined;
  let rejectReady!: (error: Error) => void;
  let resolveReady!: (value: AuthWorkerReady) => void;
  const ready = new Promise<AuthWorkerReady>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => {});
  const exited = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      closed = true;
      if (handle) live.delete(handle);
      rejectReady(new Error("Bounded auth worker exited"));
      resolve(code ?? 128);
    });
  });
  const close = () => {
    if (closing) return closing;
    closed = true;
    if (handle) live.delete(handle);
    closing = Promise.resolve().then(async () => {
      forwarder?.close();
      child.stdin.end();
      const forceStop = async () => {
        if (!effective?.path)
          throw new Error(
            "No verified auth control group for emergency cleanup",
          );
        try {
          await fs.promises.writeFile(
            path.join(effective.path, "cgroup.kill"),
            "1",
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        child.kill("SIGKILL");
      };
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanupExpired = new Promise<never>((_resolve, reject) => {
        cleanupTimer = setTimeout(() => {
          void forceStop().then(
            () => reject(new Error("Auth cleanup exceeded native drain bound")),
            reject,
          );
        }, 370_000);
      });
      try {
        await Promise.race([
          (async () => {
            try {
              await stop(tools, unit);
            } catch {
              await forceStop();
            }
            await exited;
          })(),
          cleanupExpired,
        ]);
      } finally {
        clearTimeout(cleanupTimer);
      }
    });
    return closing;
  };
  const cancel = () => {
    void close().catch(() =>
      rejectReady(new Error("Auth worker cleanup failed")),
    );
  };
  child.once("exit", cancel);
  const readyTimer = setTimeout(() => {
    rejectReady(new Error("Bounded auth startup expired"));
    cancel();
  }, 120_000);
  void ready.finally(() => clearTimeout(readyTimer)).catch(() => {});
  options.signal?.addEventListener("abort", cancel, { once: true });
  void exited
    .finally(() => {
      options.signal?.removeEventListener("abort", cancel);
      forwarder?.close();
    })
    .catch(() => {});
  let pending = "";
  child.stderr.on("data", (bytes) => {
    pending += bytes.toString("utf8");
    if (Buffer.byteLength(pending) > 16384) {
      rejectReady(new Error("Auth control frame limit"));
      cancel();
      return;
    }
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      try {
        if (line.startsWith("AGENT_SAFE_AUTH_ENFORCED ")) {
          const value = JSON.parse(line.slice(25));
          if (
            value.unit !== unit ||
            typeof value.effective?.path !== "string" ||
            !value.effective.path.startsWith("/sys/fs/cgroup/") ||
            path.basename(value.effective.path) !== unit
          )
            throw new Error("Invalid auth enforcement proof");
          effective = value.effective;
        } else if (line.startsWith("AGENT_SAFE_AUTH_READY ")) {
          const value = JSON.parse(line.slice(22));
          const meta = value.metadata;
          if (
            !effective ||
            value.unit !== unit ||
            JSON.stringify(value.effective) !== JSON.stringify(effective) ||
            !Number.isSafeInteger(value.pid) ||
            value.pid <= 0 ||
            meta?.ready !== true ||
            meta.provider !== config.provider ||
            !supportedMethods.includes(meta.method) ||
            typeof meta.credentialID !== "string" ||
            !allowedOperations({
              provider: config.provider,
              method: meta.method,
            }).includes(meta.operation) ||
            meta.guestDirectory !== config.guestDirectory ||
            meta.guestPrepared !== (config.guestDirectory !== null)
          )
            throw new Error("Invalid bounded native readiness");
          resolveReady(
            Object.freeze({
              ...meta,
              pid: value.pid,
              effective: Object.freeze({ ...effective }),
              protectedPaths,
            }),
          );
        } else throw new Error("Auth bootstrap refused");
      } catch {
        rejectReady(new Error("Bounded auth initialization failed"));
        cancel();
      }
    }
  });
  const stat = fs.readFileSync("/proc/self/stat", "utf8");
  const parentStart = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19];
  child.stdin.write(
    JSON.stringify({
      config,
      limits,
      unit,
      parentPID: process.pid,
      parentStart,
    }) + "\n",
  );
  let metadata: AuthWorkerReady;
  try {
    metadata = await ready;
    if (closed) throw new Error("Auth worker closed before readiness");
  } catch (error) {
    await close();
    throw error;
  }
  const policy = {
    operations: allowedOperations({
      provider: metadata.provider,
      method: metadata.method,
    }),
    models: [...config.models],
    maxConcurrent: 1,
  };
  forwarder = createPipeForwarder(
    {
      input: child.stdout,
      write: (bytes) =>
        new Promise<void>((resolve, reject) => {
          child.stdin.write(bytes, (error) =>
            error ? reject(new Error("Auth model pipe failed")) : resolve(),
          );
        }),
    },
    policy,
  );
  let active = false;
  handle = Object.freeze({
    unit,
    ready: metadata,
    exited,
    close,
    async forward(input: ModelRequest) {
      const anthropic = metadata.provider === "anthropic";
      const presented =
        input.headers?.[anthropic ? "x-api-key" : "authorization"];
      if (
        presented !==
        (anthropic ? config.scopeToken : `Bearer ${config.scopeToken}`)
      )
        throw new Error("Invalid scoped native auth binding");
      return handle!.request({
        operation: input.operation as AuthOperation,
        body: input.body,
        signal: input.signal,
        ...(input.headers?.["anthropic-beta"] !== undefined
          ? { anthropicBeta: input.headers["anthropic-beta"] }
          : {}),
      });
    },
    async request(input: AuthRequest) {
      validateOperation(input, {
        provider: metadata.provider,
        method: metadata.method,
        models: config.models,
      });
      if (closed || active) throw new Error("Bounded auth worker unavailable");
      if (input.signal.aborted) {
        await close();
        throw new Error("Auth request canceled");
      }
      active = true;
      const deadline = new AbortController();
      const timer = setTimeout(() => {
        deadline.abort();
        cancel();
      }, 120_000);
      const signal = AbortSignal.any([input.signal, deadline.signal]);
      input.signal.addEventListener("abort", cancel, { once: true });
      const finish = () => {
        clearTimeout(timer);
        active = false;
        input.signal.removeEventListener("abort", cancel);
      };
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          [metadata.provider === "anthropic" ? "x-api-key" : "authorization"]:
            metadata.provider === "anthropic"
              ? config.scopeToken
              : `Bearer ${config.scopeToken}`,
        };
        if (input.anthropicBeta !== undefined)
          headers["anthropic-beta"] = input.anthropicBeta;
        const response = await forwarder!.forward({
          operation: input.operation,
          body: Uint8Array.from(input.body),
          signal,
          headers,
        });
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel();
          throw new Error("Bounded auth operation refused");
        }
        const reader = response.body.getReader();
        let received = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(output) {
              try {
                const part = await reader.read();
                if (part.done) {
                  finish();
                  output.close();
                  return;
                }
                received += part.value.length;
                if (received > wireLimits.responseBytes)
                  throw new Error("Auth response limit");
                output.enqueue(part.value);
              } catch {
                finish();
                await close();
                output.error(new Error("Bounded auth response failed"));
              }
            },
            async cancel() {
              finish();
              try {
                await reader.cancel();
              } finally {
                await close();
              }
            },
          }),
          { status: 200, headers: response.headers },
        );
      } catch {
        finish();
        await close();
        throw new Error("Bounded auth request failed");
      }
    },
  }) as BoundedAuthWorker;
  live.add(handle);
  return handle;
}

export function startBoundedAuthWorker(
  options: AuthWorkerOptions,
  tools: AuthWorkerTools,
) {
  return start(options, tools, false);
}
/** Only immutable fixture artifacts with generated fake stores may use this test entry. */
export function startBoundedFixtureAuthWorker(
  options: AuthWorkerOptions,
  tools: AuthWorkerTools,
) {
  return start(options, tools, true);
}
