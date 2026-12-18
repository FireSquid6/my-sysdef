import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import {
  workerBudget,
  verifyWorkerReadback,
  type WorkerBudget,
  type WorkerReadback,
} from "./bounds";
import {
  snapshotPolicy,
  type ApprovalAuthority,
  type ApprovalRequest,
} from "./broker";
import { repository, parseGh } from "./parser";
import { repositoryId } from "./identity";
import { assertImmutableGithubCode } from "./trusted";
import { validateWorkerApproval } from "./approval-match";
import { githubRequest } from "./request";
import {
  validateWorkerJob,
  workerFrameLimit,
  type WorkerIdentity,
  type WorkerJob,
  type WorkerLaunch,
  type WorkerProof,
  type WorkerStart,
  type WorkerTools,
  type WorkerFixture,
} from "./worker-protocol";
import type { PushRequest } from "./git";
export interface GithubHostOptions {
  tools: WorkerTools;
  launch: WorkerLaunch;
  budget?: Partial<WorkerBudget>;
  authority(identity: WorkerIdentity): ApprovalAuthority;
  signal?: AbortSignal;
}
function environment(tools: WorkerTools): NodeJS.ProcessEnv {
  const runtime = `/run/user/${process.getuid!()}`;
  return {
    HOME: os.userInfo().homedir,
    PATH: [
      ...new Set(Object.values(tools).map((binary) => path.dirname(binary))),
    ].join(":"),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
}
async function control(
  tools: WorkerTools,
  argv: string[],
): Promise<{ code: number; stdout: string }> {
  const child = spawn(tools.systemctl, argv, {
    env: environment(tools),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10000,
  });
  let bytes = 0,
    stdout = "";
  child.stdout.on("data", (data) => {
    bytes += data.length;
    if (bytes > 65536) child.kill("SIGKILL");
    else stdout += data;
  });
  child.stderr.on("data", (data) => {
    bytes += data.length;
    if (bytes > 65536) child.kill("SIGKILL");
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.once("error", () =>
      reject(Error("GitHub worker service control unavailable")),
    );
    child.once("close", (value) => resolve(value ?? 1));
  });
  if (bytes > 65536) throw Error("GitHub worker service control limit");
  return { code, stdout: stdout.trim() };
}
async function stopOwnedUnit(
  tools: WorkerTools,
  unit: string,
  proof?: WorkerProof,
): Promise<void> {
  const loaded = await control(tools, [
    "--user",
    "show",
    unit,
    "--property=LoadState",
    "--value",
  ]);
  if (loaded.code !== 0) throw Error("GitHub worker cleanup unverified");
  if (loaded.stdout !== "not-found") {
    const stopped = await control(tools, ["--user", "stop", unit]);
    if (stopped.code !== 0) {
      const current = await control(tools, [
        "--user",
        "show",
        unit,
        "--property=LoadState",
        "--value",
      ]);
      if (current.code !== 0 || current.stdout !== "not-found")
        throw Error(`GitHub worker cleanup unverified: ${unit}`);
    }
  }
  if (proof) {
    const file = path.join(
      "/sys/fs/cgroup",
      proof.limits.cgroup,
      "cgroup.procs",
    );
    try {
      if (fs.readFileSync(file, "utf8").trim())
        throw Error(
          `GitHub worker descendants remain: ${unit}; do not restart`,
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
function privateRuntime(): string {
  const root = `/run/user/${process.getuid!()}`;
  const stat = fs.lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid!() ||
    stat.mode & 0o077 ||
    fs.realpathSync(root) !== root ||
    fs.statfsSync(root).type !== 0x01021994
  )
    throw Error("GitHub workers require the owned private tmpfs user runtime");
  const directory = fs.mkdtempSync(path.join(root, "agent-safe-github-"));
  fs.chmodSync(directory, 0o700);
  return directory;
}
function identity(value: unknown): WorkerIdentity {
  if (!value || typeof value !== "object")
    throw Error("Invalid worker identity");
  const fields = value as Record<string, unknown>;
  if (
    typeof fields.account !== "string" ||
    !fields.account ||
    fields.account.length > 256 ||
    /[\r\n\0]/.test(fields.account)
  )
    throw Error("Invalid worker account");
  return {
    repository: repository(fields.repository as string),
    repositoryId: repositoryId(fields.repositoryId),
    account: fields.account,
  };
}
async function createHost(
  options: GithubHostOptions,
  fixture: boolean,
  fixtureOptions?: WorkerFixture,
) {
  if (!fixture) assertImmutableGithubCode();
  const tools: WorkerTools = {
    bun: options.tools.bun,
    python: options.tools.python,
    gh: options.tools.gh,
    git: options.tools.git,
    systemdRun: options.tools.systemdRun,
    systemctl: options.tools.systemctl,
  };
  const launch = structuredClone(options.launch),
    budget = workerBudget(options.budget);
  launch.workspace = repository(launch.workspace);
  launch.policy = snapshotPolicy(launch.policy);
  if (!launch.policy.enabled) throw Error("GitHub disabled");
  for (const binary of Object.values(tools))
    if (
      !binary.startsWith("/nix/store/") ||
      !fs.realpathSync(binary).startsWith("/nix/store/") ||
      !fs.statSync(binary).isFile()
    )
      throw Error("Pinned immutable Nix host tools required");
  const state = privateRuntime();
  const pins = new Map<string, string>();
  if (launch.repositoryId)
    pins.set(launch.workspace, repositoryId(launch.repositoryId));
  let closed = false,
    busy = false,
    proof: WorkerProof | undefined,
    fixedIdentity: WorkerIdentity | undefined,
    authority: ApprovalAuthority | undefined;
  let active: Promise<unknown> | undefined;
  const lifetime = new AbortController();
  const lifetimeSignal = options.signal
    ? AbortSignal.any([lifetime.signal, options.signal])
    : lifetime.signal;
  let jobs = 0,
    requests = 0,
    attempts = 0;
  async function one(job: WorkerJob, signal?: AbortSignal): Promise<unknown> {
    validateWorkerJob(job);
    signal?.throwIfAborted();
    if (closed || lifetimeSignal.aborted || busy || ++jobs > 256)
      throw Error("GitHub host job unavailable/capacity limit");
    busy = true;
    const abort = new AbortController();
    const requestSignal = AbortSignal.any([
      lifetimeSignal,
      abort.signal,
      ...(signal ? [signal] : []),
    ]);
    const directory = fs.mkdtempSync(path.join(state, "github-job-"));
    fs.chmodSync(directory, 0o700);
    const unit = `agent-safe-github-${randomUUID()}.service`;
    fs.writeFileSync(path.join(directory, ".worker-state"), unit, {
      mode: 0o600,
      flag: "wx",
    });
    const args = [
      "--user",
      "--quiet",
      "--wait",
      "--pipe",
      "--collect",
      `--unit=${unit}`,
      "--service-type=exec",
      `--working-directory=${directory}`,
      "--property=KillMode=control-group",
      "--property=SendSIGKILL=yes",
      "--property=TimeoutStopSec=5s",
      "--property=Restart=no",
      "--property=NoNewPrivileges=yes",
      "--property=OOMPolicy=stop",
      "--property=RuntimeMaxSec=180s",
      "--property=LimitCORE=0",
      "--property=LimitNOFILE=256",
      `--property=CPUQuota=${budget.cpuPercent}%`,
      "--property=CPUQuotaPeriodSec=100ms",
      `--property=MemoryMax=${budget.memoryBytes}`,
      "--property=MemorySwapMax=0",
      `--property=TasksMax=${budget.tasks}`,
      "--property=UnsetEnvironment=LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT LD_DEBUG LD_DEBUG_OUTPUT GCONV_PATH GLIBC_TUNABLES BASH_ENV ENV PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONINSPECT PYTHONUSERBASE PYTHONPYCACHEPREFIX BUN_OPTIONS BUN_INSPECT NODE_OPTIONS NODE_PATH",
      tools.python,
      "-I",
      "-S",
      path.join(import.meta.dir, "host-bootstrap.py"),
      tools.bun,
      directory,
      unit,
      fixture ? "fixture" : "production",
      String(budget.cpuPercent),
      String(budget.memoryBytes),
      String(budget.tasks),
    ];
    const child = spawn(tools.systemdRun, args, {
      cwd: directory,
      env: environment(tools),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false,
      ready = false,
      jobProof: WorkerProof | undefined,
      output = 0,
      errors = 0,
      frames = 0;
    const complete = Promise.withResolvers<unknown>();
    void complete.promise.catch(() => {});
    const fail = () => {
      if (!settled) {
        settled = true;
        complete.reject(Error("Scoped GitHub host job unavailable or refused"));
      }
    };
    const send = (message: unknown) =>
      new Promise<void>((resolve, reject) => {
        const frame = JSON.stringify(message) + "\n";
        if (Buffer.byteLength(frame) > workerFrameLimit) {
          reject(Error("Worker request limit"));
          return;
        }
        child.stdin.write(frame, (error) =>
          error ? reject(Error("Worker request channel failed")) : resolve(),
        );
      });
    child.stdin.on("error", fail);
    child.on("error", fail);
    const exited = new Promise<void>((resolve) =>
      child.once("close", () => {
        fail();
        resolve();
      }),
    );
    child.stdout.on("data", (data) => {
      output +=
        typeof data === "string" ? Buffer.byteLength(data) : data.length;
      if (output > 32 * 1024 * 1024) {
        child.stdout.destroy();
        fail();
      }
    });
    child.stderr.on("data", (data) => {
      errors += data.length;
      if (errors > 65536) {
        child.stderr.destroy();
        fail();
      }
    });
    const input = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Set<string>();
    const expectedRepo =
      job.kind === "gh"
        ? repository(
            parseGh(job.argv).repository ?? job.repository ?? launch.workspace,
          )
        : launch.workspace;
    const cancel = () => fail();
    requestSignal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      abort.abort();
      fail();
    }, 180000);
    const read = (async () => {
      for await (const line of input) {
        if (settled) continue;
        if (++frames > 32 || Buffer.byteLength(line) > workerFrameLimit)
          throw Error("Worker response limit");
        const message = JSON.parse(line);
        if (message.type === "ready") {
          if (ready) throw Error("Replayed worker readiness");
          const actual = identity(message.identity);
          verifyWorkerReadback(message.limits as WorkerReadback, budget);
          if (
            actual.repository !== launch.workspace ||
            (launch.account && actual.account !== launch.account) ||
            (launch.repositoryId &&
              actual.repositoryId !== launch.repositoryId) ||
            (fixedIdentity &&
              JSON.stringify(actual) !== JSON.stringify(fixedIdentity)) ||
            !message.limits.cgroup.endsWith(`/${unit}`)
          )
            throw Error("Worker identity/resource mismatch");
          ready = true;
          jobProof = { unit, identity: actual, limits: message.limits };
          proof = structuredClone(jobProof);
          pins.set(actual.repository, actual.repositoryId);
        } else if (message.type === "repository") {
          if (!ready) throw Error("Unverified worker metadata");
          const repo = repository(message.repository),
            id = repositoryId(message.repositoryId);
          if (
            (pins.has(repo) && pins.get(repo) !== id) ||
            (!pins.has(repo) && pins.size >= 128)
          )
            throw Error("Immutable repository identity changed/capacity limit");
          pins.set(repo, id);
        } else if (message.type === "approval") {
          const request = message.request as ApprovalRequest;
          if (
            !ready ||
            !authority ||
            pending.size ||
            typeof message.id !== "string" ||
            !/^[a-f0-9-]{36}$/.test(message.id) ||
            request.session !== launch.session ||
            request.account !== jobProof!.identity.account ||
            repository(request.repository) !== expectedRepo
          )
            throw Error("Invalid worker approval request");
          validateWorkerApproval(
            request,
            job,
            launch,
            jobProof!.identity,
            pins,
          );
          pending.add(message.id);
          void authority
            .authorize(request, requestSignal)
            .then(async (approved) => {
              pending.delete(message.id);
              if (!settled && !requestSignal.aborted)
                await send({ type: "decision", id: message.id, approved });
            })
            .catch(fail);
        } else if (message.type === "result") {
          if (!message.ok || !ready || pending.size)
            throw Error("Worker operation failed");
          settled = true;
          complete.resolve(message.result);
        } else throw Error("Unknown worker response");
      }
    })().catch(fail);
    const start: WorkerStart = {
      unit,
      tools,
      launch,
      budget,
      job,
      expected: fixedIdentity,
      pinnedRepositories: Object.fromEntries(pins),
      ...(fixture && fixtureOptions ? { fixture: fixtureOptions } : {}),
    };
    try {
      await send({ type: "start", start });
      return await complete.promise;
    } finally {
      clearTimeout(timer);
      requestSignal.removeEventListener("abort", cancel);
      abort.abort();
      child.stdin.destroy();
      input.close();
      let stopped = false;
      try {
        await stopOwnedUnit(tools, unit, jobProof);
        stopped = true;
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await exited;
        await read;
        if (stopped) fs.rmSync(directory, { recursive: true, force: true });
        else closed = true;
        busy = false;
      }
    }
  }
  async function perform(job: WorkerJob, signal?: AbortSignal) {
    if (++attempts > 256) throw Error("GitHub host request capacity limit");
    if (active) throw Error("GitHub host job limit (1)");
    const operation = one(job, signal);
    active = operation;
    try {
      return await operation;
    } finally {
      if (active === operation) active = undefined;
    }
  }
  try {
    fixedIdentity = identity(await perform({ kind: "identity" }));
    authority = options.authority(structuredClone(fixedIdentity));
  } catch (error) {
    closed = true;
    lifetime.abort();
    fs.rmSync(state, { recursive: true, force: true });
    throw error;
  }
  const service = {
    identity: structuredClone(fixedIdentity),
    budget: { ...budget },
    lastProof: () => (proof ? structuredClone(proof) : undefined),
    broker: {
      async run(
        argv: string[],
        requestedRepository?: string,
        reason = "",
        signal?: AbortSignal,
      ): Promise<{ stdout: string; exitCode: number }> {
        const result = (await perform(
          { kind: "gh", argv, repository: requestedRepository, reason },
          signal,
        )) as { stdout: string; exitCode: number };
        if (
          !result ||
          typeof result.stdout !== "string" ||
          !Number.isInteger(result.exitCode)
        )
          throw Error("Invalid gh worker result");
        return { stdout: result.stdout, exitCode: result.exitCode };
      },
      listApprovals: () => authority!.list(launch.session),
      revokeApproval: (id: string) => authority!.revoke(launch.session, id),
    },
    git: {
      async refs(signal?: AbortSignal) {
        return (await perform({ kind: "git-refs" }, signal)) as {
          defaultBranch: string | null;
          refs: Record<string, string>;
        };
      },
      async fetch(name: string, signal?: AbortSignal) {
        const result = (await perform(
          { kind: "git-fetch", branch: name },
          signal,
        )) as { commit: string; pack: string };
        if (
          !result ||
          typeof result.pack !== "string" ||
          result.pack.length > 11184812
        )
          throw Error("Invalid Git worker pack");
        return {
          commit: result.commit,
          pack: Buffer.from(result.pack, "base64"),
        };
      },
      async push(request: PushRequest, signal?: AbortSignal) {
        if (
          !(request.pack instanceof Uint8Array) ||
          request.pack.length > 8 * 1024 * 1024 ||
          Object.keys(request).some(
            (key) =>
              !["branch", "old", "commit", "pack", "reason"].includes(key),
          )
        )
          throw Error("Invalid scoped push request");
        const result = (await perform(
          {
            ...request,
            kind: "git-push",
            pack: Buffer.from(request.pack).toString("base64"),
          },
          signal,
        )) as { ok?: boolean };
        if (result?.ok !== true) throw Error("Git worker did not confirm push");
      },
      async view(
        request: { branch: string; commit: string; base?: string },
        signal?: AbortSignal,
      ) {
        const result = (await perform(
          { ...request, kind: "git-view" },
          signal,
        )) as { text?: string };
        if (typeof result?.text !== "string")
          throw Error("Invalid Git worker view");
        return result.text;
      },
    },
    async close() {
      closed = true;
      lifetime.abort();
      await active?.catch(() => {});
      fs.rmSync(state, { recursive: true, force: true });
    },
  };
  const admit = () => {
    if (closed || active || ++requests > 256)
      throw Error("GitHub request channel unavailable/capacity limit");
  };
  async function dispatch(
    value: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const job = githubRequest(value, launch.session, fixedIdentity!.repository);
    if (job.kind === "gh")
      return service.broker.run(job.argv, job.repository, job.reason, signal);
    if (job.kind === "git-refs") return service.git.refs(signal);
    if (job.kind === "git-fetch") {
      const result = await service.git.fetch(job.branch, signal);
      return {
        commit: result.commit,
        pack: Buffer.from(result.pack).toString("base64"),
      };
    }
    if (job.kind === "git-push") {
      await service.git.push(
        {
          branch: job.branch,
          old: job.old,
          commit: job.commit,
          pack: Buffer.from(job.pack, "base64"),
          reason: job.reason,
        },
        signal,
      );
      return { ok: true };
    }
    return {
      text: await service.git.view(
        { branch: job.branch, commit: job.commit, base: job.base },
        signal,
      ),
    };
  }
  return {
    ...service,
    async handle(value: unknown, signal?: AbortSignal) {
      admit();
      return dispatch(value, signal);
    },
    async handleJson(
      bytes: Uint8Array,
      signal?: AbortSignal,
    ): Promise<Uint8Array> {
      admit();
      if (!(bytes instanceof Uint8Array) || bytes.length > 12 * 1024 * 1024)
        throw Error("GitHub request framing limit");
      let value: unknown;
      try {
        value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        throw Error("Invalid GitHub request encoding");
      }
      const response = Buffer.from(
        JSON.stringify(await dispatch(value, signal)),
      );
      if (response.length > 12 * 1024 * 1024)
        throw Error("GitHub response framing limit");
      return response;
    },
  };
}
/** Host-only constructor: fixed source/helper, typed jobs, independent verified cgroup per job. */
export function createBoundedGithubService(options: GithubHostOptions) {
  return createHost(options, false);
}
/** Private immutable test package only; production packages have no native-settings.json. */
export function nativeCredentialFixtureBoundedGithubService(
  options: GithubHostOptions,
) {
  assertImmutableGithubCode();
  const settings = JSON.parse(
    fs.readFileSync(
      path.join(import.meta.dir, "fixtures/native-settings.json"),
      "utf8",
    ),
  );
  const config = `/run/user/${process.getuid!()}/agent-safe-native-fixture/home/.config/gh`;
  if (
    options.tools.gh !== settings.gh ||
    options.launch.ghConfigDirectory !== config ||
    (options.launch.keyringSocket !== undefined &&
      options.launch.keyringSocket !== `/run/user/${process.getuid!()}/bus`)
  )
    throw Error("Only the private native credential fixture is supported");
  return createHost(
    {
      ...options,
      budget: { cpuPercent: 100, memoryBytes: 1024 ** 3, tasks: 256 },
    },
    false,
  );
}
/** Resource/IPC fixture only. Still uses real service/cgroup checks; never a sandbox route. */
export function fixtureBoundedGithubService(
  options: GithubHostOptions,
  fixture?: WorkerFixture,
) {
  return createHost(options, true, fixture);
}
