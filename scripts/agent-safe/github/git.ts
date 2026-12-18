import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { branch, oid, repository, type Group } from "./parser";
import { assertHostWorkerBounds } from "./bounds";
import { lookupRepositoryId, repositoryId } from "./identity";
import { assertImmutableGithubCode } from "./trusted";
import {
  directoryCapability,
  snapshotPolicy,
  type ApprovalAuthority,
  type Duration,
  type Policy,
} from "./broker";

export const gitLimits = {
  packBytes: 8 * 1024 * 1024,
  outputBytes: 16 * 1024 * 1024,
  timeoutMs: 30000,
};
export interface Credential {
  account: string;
  username: string;
  password: string;
}
export interface GitOptions {
  git: string;
  python: string;
  workspace: string;
  repositoryId: string;
  account: string;
  session: string;
  policy: Policy;
  approvals: ApprovalAuthority;
  // Trusted host-only adapter; never serialized over the request channel.
  credential: () => Promise<Credential>;
}
export interface PushRequest {
  branch: string;
  old: string | null;
  commit: string;
  pack: Uint8Array;
  reason?: string;
}
interface Remote {
  url: string;
  protocol: "https" | "file";
  header?: string;
  proxy?: string;
  ca?: string;
  python?: string;
  deadline?: number;
  signal?: AbortSignal;
}
function run(
  git: string,
  cwd: string,
  remote: Remote,
  args: string[],
  input?: Uint8Array,
): Buffer {
  remote.signal?.throwIfAborted();
  const env: Record<string, string> = {
    PATH: path.dirname(git),
    HOME: cwd,
    TMPDIR: cwd,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: remote.protocol,
    GIT_NO_REPLACE_OBJECTS: "1",
    ...(remote.proxy ? { HTTPS_PROXY: remote.proxy } : {}),
    ...(remote.ca ? { GIT_SSL_CAINFO: remote.ca } : {}),
    GIT_CONFIG_COUNT: remote.header ? "1" : "0",
    ...(remote.header
      ? {
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: remote.header,
        }
      : {}),
  };
  if (!remote.python || !path.isAbsolute(remote.python))
    throw Error("Trusted host Python required");
  const remaining =
    (remote.deadline ?? Date.now() + gitLimits.timeoutMs) - Date.now();
  if (remaining <= 0) throw Error("Git job expired");
  const result = spawnSync(
    remote.python,
    [
      "-I",
      "-S",
      path.join(import.meta.dir, "limits.py"),
      git,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "fetch.recurseSubmodules=false",
      "-c",
      "maintenance.auto=false",
      "-c",
      "gc.auto=0",
      "-c",
      "push.followTags=false",
      "-c",
      "credential.helper=",
      "-c",
      "http.followRedirects=false",
      "-c",
      "http.sslVerify=true",
      "-c",
      `http.proxy=${remote.proxy ?? ""}`,
      "-c",
      "http.maxRequests=1",
      "-c",
      "protocol.version=2",
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "transfer.fsckObjects=true",
      ...args,
    ],
    {
      cwd,
      env,
      input,
      maxBuffer: gitLimits.outputBytes,
      timeout: Math.min(gitLimits.timeoutMs, remaining),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  // stderr can contain credentials/remote text. Never include it in returned errors.
  if (result.error || result.status !== 0)
    throw Error(
      "Scoped Git failed (invalid objects, stale refs, limits or remote denial); no fallback",
    );
  return result.stdout;
}
function worker<T>(git: string, remote: Remote, action: (cwd: string) => T): T {
  if (!path.isAbsolute(git) || !fs.statSync(git).isFile())
    throw Error("Trusted absolute Git binary required");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safe-git-"));
  fs.chmodSync(cwd, 0o700);
  try {
    run(git, cwd, remote, ["init", "--bare", "--template=", "."]);
    return action(cwd);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
function snapshot(
  git: string,
  cwd: string,
  remote: Remote,
  name: string,
  requireDefault = true,
) {
  const rows = run(git, cwd, remote, [
    "ls-remote",
    "--symref",
    remote.url,
    "HEAD",
    `refs/heads/${name}`,
  ])
    .toString("utf8")
    .trim()
    .split("\n");
  let defaultBranch = "",
    defaultTip = "",
    tip: string | null = null;
  for (const row of rows) {
    const [value, ref] = row.split("\t");
    if (ref === "HEAD" && value?.startsWith("ref: refs/heads/"))
      defaultBranch = branch(value.slice(16));
    else if (ref === "HEAD") defaultTip = oid(value!);
    else if (ref === `refs/heads/${name}`) tip = oid(value!);
    else if (row) throw Error("Unexpected remote metadata");
  }
  if (requireDefault && (!defaultBranch || !defaultTip))
    throw Error("Unknown live default branch; updates refused");
  return { defaultBranch, defaultTip, tip };
}
function validatePack(pack: Uint8Array) {
  if (
    !(pack instanceof Uint8Array) ||
    pack.length < 12 ||
    pack.length > gitLimits.packBytes ||
    Buffer.from(pack.subarray(0, 4)).toString() !== "PACK"
  )
    throw Error("Expected bounded non-thin Git pack");
}
// All network access is fixed Git HTTPS endpoints, never an agent-supplied URL/refspec.
export class ScopedGit {
  private busy = false;
  private readonly options: GitOptions;
  protected remote: Remote | null = null;
  private fixtureIdentity: (() => Promise<string>) | undefined;
  constructor(options: GitOptions) {
    this.options = {
      ...options,
      workspace: repository(options.workspace),
      repositoryId: repositoryId(options.repositoryId),
      policy: snapshotPolicy(options.policy),
    };
  }
  private async connect(signal?: AbortSignal): Promise<Remote> {
    signal?.throwIfAborted();
    if (this.remote) {
      if (
        !this.fixtureIdentity ||
        repositoryId(await this.fixtureIdentity()) !== this.options.repositoryId
      )
        throw Error("Immutable Git repository identity changed");
      return this.remote;
    }
    assertImmutableGithubCode();
    assertHostWorkerBounds();
    const credential = await this.options.credential();
    if (
      credential.account !== this.options.account ||
      !credential.username ||
      !credential.password ||
      /[\r\n\0:]/.test(credential.username) ||
      /[\r\n\0]/.test(credential.password)
    )
      throw Error("Credential launch account mismatch");
    if (
      (await lookupRepositoryId(
        this.options.workspace,
        credential.password,
        undefined,
        signal,
      )) !== this.options.repositoryId
    )
      throw Error("Immutable Git repository identity changed");
    const encoded = Buffer.from(
      `${credential.username}:${credential.password}`,
    ).toString("base64");
    return {
      url: `https://github.com/${this.options.workspace}.git`,
      protocol: "https",
      header: `Authorization: Basic ${encoded}`,
    };
  }
  private async approve(
    group: Group,
    exact: string,
    reason: string,
    once = false,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const decision = this.options.policy.groups[group] ?? "ask";
    if (decision === "deny") throw Error("Git policy denied");
    if (decision === "allow" && !once && group !== "workflow_definition_push")
      return;
    const durations: Duration[] = once
      ? ["once"]
      : directoryCapability(group)
        ? ["once", "session", "directory"]
        : ["once", "session"];
    if (
      !(await this.options.approvals.authorize(
        {
          session: this.options.session,
          account: this.options.account,
          repository: this.options.workspace,
          group,
          exact,
          capability: directoryCapability(group),
          durations,
          reason: reason.slice(0, 512),
        },
        signal,
      ))
    )
      throw Error("Git approval denied");
    signal?.throwIfAborted();
  }
  private async job<T>(
    action: (remote: Remote) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.busy) throw Error("Git job limit (1)");
    if (!this.options.policy.enabled) throw Error("GitHub disabled");
    this.busy = true;
    try {
      return await action({
        ...(await this.connect(signal)),
        python: this.options.python,
        deadline: Date.now() + 60000,
        signal,
      });
    } finally {
      this.busy = false;
    }
  }
  async refs(
    signal?: AbortSignal,
  ): Promise<{ defaultBranch: string | null; refs: Record<string, string> }> {
    return this.job(async (remote) => {
      await this.approve(
        "workspace_read",
        JSON.stringify({
          refs: this.options.workspace,
          repositoryId: this.options.repositoryId,
        }),
        "Scoped branch metadata",
        false,
        signal,
      );
      remote = { ...remote, ...(await this.connect(signal)) };
      return worker(this.options.git, remote, (cwd) => {
        const rows = run(this.options.git, cwd, remote, [
          "ls-remote",
          "--symref",
          remote.url,
          "HEAD",
          "refs/heads/*",
        ])
          .toString("utf8")
          .trim()
          .split("\n");
        if (rows.length > 1026)
          throw Error("Scoped branch list exceeds 1024 refs");
        const refs: Record<string, string> = Object.create(null);
        let defaultBranch: string | null = null;
        for (const row of rows) {
          if (!row) continue;
          const [value, ref] = row.split("\t");
          if (ref === "HEAD") {
            if (value?.startsWith("ref: refs/heads/"))
              defaultBranch = branch(value.slice(16));
            else oid(value!);
            continue;
          }
          if (!ref?.startsWith("refs/heads/"))
            throw Error("Unsupported advertised ref");
          const name = branch(ref.slice(11));
          if (Object.hasOwn(refs, name))
            throw Error("Duplicate advertised ref");
          refs[name] = oid(value!);
        }
        return { defaultBranch, refs };
      });
    }, signal);
  }
  async fetch(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ commit: string; pack: Uint8Array }> {
    return this.fetchBranch(
      name,
      { fetch: name, repositoryId: this.options.repositoryId },
      signal,
    );
  }
  private async fetchBranch(
    name: string,
    exact: object,
    signal?: AbortSignal,
  ): Promise<{ commit: string; pack: Uint8Array }> {
    branch(name);
    return this.job(async (remote) => {
      await this.approve(
        "workspace_read",
        JSON.stringify(exact),
        "Scoped fetch",
        false,
        signal,
      );
      remote = { ...remote, ...(await this.connect(signal)) };
      return worker(this.options.git, remote, (cwd) => {
        const before = snapshot(this.options.git, cwd, remote, name, false);
        if (!before.tip) throw Error("Branch not found");
        run(this.options.git, cwd, remote, [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          remote.url,
          `refs/heads/${name}:refs/broker/export`,
        ]);
        const commit = oid(
          run(this.options.git, cwd, remote, [
            "rev-parse",
            "refs/broker/export",
          ])
            .toString()
            .trim(),
        );
        if (commit !== before.tip) throw Error("Fetch changed; retry");
        const pack = run(
          this.options.git,
          cwd,
          remote,
          ["pack-objects", "--stdout", "--revs"],
          Buffer.from(`${commit}\n`),
        );
        if (pack.length > gitLimits.packBytes)
          throw Error("Pack limit; large repositories unsupported");
        return { commit, pack };
      });
    }, signal);
  }
  async view(
    request: {
      branch: string;
      commit: string;
      base?: string;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      !request ||
      Object.keys(request).some(
        (key) => !["branch", "commit", "base"].includes(key),
      )
    )
      throw Error("Unsupported Git view option");
    branch(request.branch);
    oid(request.commit);
    if (request.base) oid(request.base);
    const input = { ...request };
    const fetched = await this.fetchBranch(
      input.branch,
      { view: input, repositoryId: this.options.repositoryId },
      signal,
    );
    return this.job(
      async (remote) =>
        worker(this.options.git, remote, (cwd) => {
          run(
            this.options.git,
            cwd,
            remote,
            ["index-pack", "--stdin", "--strict"],
            fetched.pack,
          );
          run(this.options.git, cwd, remote, [
            "merge-base",
            "--is-ancestor",
            input.commit,
            fetched.commit,
          ]);
          if (input.base) {
            run(this.options.git, cwd, remote, [
              "merge-base",
              "--is-ancestor",
              input.base,
              fetched.commit,
            ]);
            return run(this.options.git, cwd, remote, [
              "diff",
              "--no-ext-diff",
              "--no-textconv",
              input.base,
              input.commit,
              "--",
            ]).toString("utf8");
          }
          return run(this.options.git, cwd, remote, [
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--format=fuller",
            "--stat",
            "--patch",
            input.commit,
            "--",
          ]).toString("utf8");
        }),
      signal,
    );
  }
  async push(request: PushRequest, signal?: AbortSignal): Promise<void> {
    if (
      !request ||
      Object.keys(request).some(
        (key) => !["branch", "old", "commit", "pack", "reason"].includes(key),
      )
    )
      throw Error("Unsupported push option");
    branch(request.branch);
    oid(request.commit);
    if (request.old !== null) oid(request.old);
    validatePack(request.pack);
    // Snapshot request buffers before crossing an asynchronous approval boundary.
    const input = { ...request, pack: Buffer.from(request.pack) };
    return this.job(async (remote) => {
      // Keep quarantine open while waiting on the host authority; never reopen an agent repo.
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safe-git-"));
      fs.chmodSync(cwd, 0o700);
      try {
        const git = this.options.git;
        if (!path.isAbsolute(git) || !fs.statSync(git).isFile())
          throw Error("Trusted absolute Git binary required");
        run(git, cwd, remote, ["init", "--bare", "--template=", "."]);
        const before = snapshot(git, cwd, remote, input.branch);
        if (before.tip !== input.old) throw Error("Prior tip mismatch");
        if (before.tip)
          run(git, cwd, remote, [
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            remote.url,
            `refs/heads/${input.branch}:refs/broker/base`,
          ]);
        run(
          git,
          cwd,
          remote,
          ["index-pack", "--stdin", "--strict"],
          input.pack,
        );
        const commit = run(git, cwd, remote, ["cat-file", "-t", input.commit])
          .toString()
          .trim();
        if (commit !== "commit") throw Error("Only commits may be pushed");
        if (input.old)
          run(git, cwd, remote, [
            "merge-base",
            "--is-ancestor",
            input.old,
            input.commit,
          ]);
        // New branches compare against live default, so introducing workflows cannot skip approval.
        if (!input.old)
          run(git, cwd, remote, [
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            remote.url,
            `refs/heads/${before.defaultBranch}:refs/broker/default`,
          ]);
        const base = input.old ?? before.defaultTip;
        const commits = run(git, cwd, remote, [
          "rev-list",
          "--max-count=257",
          input.commit,
          `^${base}`,
        ])
          .toString("utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        if (commits.length > 256)
          throw Error("Push exceeds 256-commit inspection limit");
        let workflow = false;
        for (const commitOid of commits) {
          const paths = run(git, cwd, remote, [
            "diff-tree",
            "--root",
            "-m",
            "--no-commit-id",
            "--name-only",
            "-r",
            "-z",
            oid(commitOid),
          ]);
          if (
            paths
              .toString("utf8")
              .split("\0")
              .some((file) => file.startsWith(".github/workflows/"))
          )
            workflow = true;
        }
        const protectedBranch =
          input.branch === before.defaultBranch ||
          this.options.policy.extraProtectedBranches.includes(input.branch);
        const exact = JSON.stringify({
          repository: this.options.workspace,
          repositoryId: this.options.repositoryId,
          branch: input.branch,
          prior: input.old,
          commit: input.commit,
          defaultBranch: before.defaultBranch,
          defaultTip: before.defaultTip,
        });
        await this.approve(
          protectedBranch ? "default_branch_update" : "workspace_branch_push",
          exact,
          input.reason ?? "",
          protectedBranch,
          signal,
        );
        if (workflow)
          await this.approve(
            "workflow_definition_push",
            exact,
            input.reason ?? "",
            false,
            signal,
          );
        remote = { ...remote, ...(await this.connect(signal)) };
        const after = snapshot(git, cwd, remote, input.branch);
        if (JSON.stringify(before) !== JSON.stringify(after))
          throw Error("Remote changed; new approval required");
        // Lease is CAS only: ancestry was independently checked above; no force/non-FF API exists.
        run(git, cwd, remote, [
          "push",
          "--porcelain",
          `--force-with-lease=refs/heads/${input.branch}:${input.old ?? ""}`,
          remote.url,
          `${input.commit}:refs/heads/${input.branch}`,
        ]);
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }, signal);
  }
}
// Fixture-only path adapters: never exposed by the production request router.
export function fixtureHttpsGit(
  options: GitOptions,
  proxy: string,
  ca: string,
): ScopedGit {
  if (!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(proxy) || !path.isAbsolute(ca))
    throw Error("Loopback fixture TLS proxy/CA required");
  const broker = new ScopedGit(options);
  Object.assign(broker, {
    fixtureIdentity: async () => options.repositoryId,
    remote: {
      url: `https://github.com/${repository(options.workspace)}.git`,
      protocol: "https",
      proxy,
      ca,
      header: "Authorization: Basic Zml4dHVyZTpub3QtYS1yZWFsLXRva2Vu",
    },
  });
  return broker;
}

export function fixtureGit(
  options: GitOptions,
  bareRepository: string,
  identity: () => Promise<string> = async () => options.repositoryId,
): ScopedGit {
  const broker = new ScopedGit(options);
  const root = fs.realpathSync(bareRepository);
  if (
    !fs.statSync(root).isDirectory() ||
    !fs.existsSync(path.join(root, "HEAD"))
  )
    throw Error("Expected trusted fixture bare repository");
  Object.assign(broker, {
    remote: { url: root, protocol: "file" },
    fixtureIdentity: identity,
  });
  return broker;
}
