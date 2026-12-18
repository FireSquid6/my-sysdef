import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import {
  createGithubPipeForwarder,
  serveGithubChannel,
  startGithubRelayFd,
} from "../scripts/agent-safe/github/relay";
import { parseGh, ghArgv, branch } from "../scripts/agent-safe/github/parser";
import {
  GithubBroker,
  type ApprovalAuthority,
  type ApprovalRequest,
  type Metadata,
  type Policy,
} from "../scripts/agent-safe/github/broker";
import {
  fixtureGit,
  fixtureHttpsGit,
  type GitOptions,
} from "../scripts/agent-safe/github/git";
import { fixtureGhTransport } from "../scripts/agent-safe/github/gh";
import { OperationRoutes } from "../scripts/agent-safe/github/routes";
import {
  githubUpstream,
  type GithubUpstream,
} from "../scripts/agent-safe/github/tls";
import { readBoundedBody } from "../scripts/agent-safe/github/streams";
import { parse as parseGraphql, type SelectionSetNode } from "graphql";
import { createCapabilityAuthority } from "../scripts/agent-safe/approvals/capabilities";
import { tomlPersistence } from "../scripts/agent-safe/approvals/persistence";
import { requestGh } from "../scripts/agent-safe/github/guest";
import { ghCredential, parseGhCredential } from "../scripts/agent-safe/github/credentials";
import { lookupRepositoryId } from "../scripts/agent-safe/github/identity";
import {
  createBoundedGithubService,
  fixtureBoundedGithubService,
  type GithubHostOptions,
} from "../scripts/agent-safe/github/service";
import {
  verifyWorkerReadback,
  workerBudget,
} from "../scripts/agent-safe/github/bounds";
import { githubRequest } from "../scripts/agent-safe/github/request";
import { validateWorkerApproval } from "../scripts/agent-safe/github/approval-match";

const sha = "a".repeat(40);
const policy: Policy = {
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
  extraProtectedBranches: ["release"],
};
function authority(approve = true) {
  const requests: ApprovalRequest[] = [];
  const adapter: ApprovalAuthority = {
    authorize: async (request) => {
      requests.push(request);
      return approve;
    },
    list: async (session) => [session],
    revoke: async () => {},
  };
  return { requests, adapter };
}
function harness(
  options: {
    approve?: boolean;
    visibility?: "public" | "private";
    change?: boolean;
    exitCode?: number;
    fork?: boolean;
    workflow?: boolean;
    baseChange?: boolean;
    idChange?: boolean;
  } = {},
) {
  const auth = authority(options.approve);
  const calls: readonly string[][] = [];
  let lookups = 0;
  const host = {
    async metadata(repo: string, pr?: string): Promise<Metadata> {
      lookups++;
      return {
        repository: repo,
        repositoryId: options.idChange && lookups > 1 ? "REPO_2" : "REPO_1",
        account: options.change && lookups > 1 ? "other" : "alice",
        visibility: options.visibility ?? "public",
        defaultBranch: "trunk",
        defaultTip: sha,
        ...(pr
          ? {
              pr: {
                number: pr,
                head: sha,
                base:
                  options.baseChange && lookups > 1
                    ? "c".repeat(40)
                    : "b".repeat(40),
                headRepository: options.fork ? "fork/repo" : repo,
                baseRepository: repo,
                workflowChanged: options.workflow ?? false,
              },
            }
          : {}),
      };
    },
    async execute(argv: readonly string[]) {
      (calls as string[][]).push([...argv]);
      return { stdout: "fixture", exitCode: options.exitCode ?? 0 };
    },
  };
  return {
    auth,
    calls,
    host,
    broker: new GithubBroker(
      "session-1",
      "Owner/Repo",
      "alice",
      policy,
      host,
      auth.adapter,
      "REPO_1",
    ),
  };
}
describe("strict familiar gh -> structured operations -> explicit argv", () => {
  for (const args of [
    ["repo", "view"],
    ["issue", "list", "--limit", "5"],
    ["issue", "view", "1", "--comments"],
    ["issue", "create", "--title", "hello", "--body", "literal\nbody"],
    ["issue", "edit", "1", "--title", "new"],
    ["issue", "comment", "1", "--body", "ok"],
    ["issue", "label", "1", "--add", "bug"],
    ["issue", "assign", "1", "--add", "alice"],
    ["issue", "close", "1"],
    ["issue", "reopen", "1"],
    ["pr", "list"],
    ["pr", "list", "--author", "@me", "--head", "feature/日本語"],
    ["pr", "view", "2"],
    ["pr", "diff", "2"],
    ["pr", "checks", "2"],
    [
      "pr",
      "create",
      "--title",
      "hello",
      "--body",
      "body",
      "--head",
      "feature",
      "--base",
      "trunk",
      "--draft",
    ],
    ["pr", "edit", "2", "--body", "body"],
    ["pr", "comment", "2", "--body", "ok"],
    ["pr", "reviewer", "2", "--add", "alice"],
    ["pr", "ready", "2"],
    ["run", "list"],
    ["run", "view", "5"],
    ["run", "log", "5"],
    ["run", "watch", "5", "--exit-status"],
  ])
    test(args.join(" "), () => {
      const operation = parseGh(args);
      const compiled = ghArgv(operation, "Owner/Repo");
      if (operation.kind !== "repo.view") expect(compiled).toContain("--repo");
      expect(compiled).toContain("owner/repo");
      expect(operation.kind).toBe(`${args[0]}.${args[1]}`);
    });
  for (const args of [
    ["api", "user"],
    ["auth", "token"],
    ["alias", "set"],
    ["extension", "exec"],
    ["repo", "delete"],
    ["repo", "view", "-R", "other/repo"],
    ["repo", "view", "--repo", "other/repo"],
    ["repo", "view", "https://github.com/other/repo"],
    ["issue", "comment", "1", "--body-file", "/etc/passwd"],
    ["issue", "comment", "1", "--body", "-"],
    ["issue", "list", "--limit", "101"],
    ["pr", "list", "--author", "alice repo:evil/private"],
    ["pr", "list", "--head", "feature\u0085OR\u0085other"],
    ["pr", "list", "--head", "fork:feature"],
    ["issue", "view", "https://github.com/o/r/issues/1"],
    [
      "pr",
      "create",
      "--title",
      "x",
      "--body",
      "x",
      "--head",
      "evil:feature",
      "--base",
      "trunk",
    ],
    ["pr", "merge", "1", "--admin"],
    ["pr", "merge", "1", "--squash", "--merge"],
    ["run", "view", "1", "--log", "--log"],
    ["repo", "view", "--jq", "env"],
    ["repo", "view", "--web"],
    ["GH_REPO=evil/repo", "repo", "view"],
  ])
    test(`reject ${args.join(" ")}`, () =>
      expect(() => parseGh(args)).toThrow());
  test("explicit repo view is structured, not a URL/override escape", () => {
    expect(parseGh(["repo", "view", "Public/Docs"]).repository).toBe(
      "public/docs",
    );
  });
  test("label/reviewer aliases compile builtins, not aliases", () => {
    expect(
      ghArgv(parseGh(["issue", "label", "1", "--add", "bug"]), "o/r"),
    ).toEqual(["issue", "edit", "1", "--repo", "o/r", "--add-label", "bug"]);
  });
  for (const name of [
    "--force",
    "refs/../tags/x",
    "a.lock",
    "x//y",
    "HEAD@{1}",
    "x:main",
  ])
    test(`reject ref ${name}`, () => expect(() => branch(name)).toThrow());
});
describe("policy and identity (mock host, not integrated gh acceptance)", () => {
  test("workspace routine writes need no prompt", async () => {
    const h = harness();
    await h.broker.run(["issue", "close", "1"]);
    expect(h.auth.requests).toHaveLength(0);
    expect(h.calls).toHaveLength(1);
  });
  test("familiar positional repo view verifies public metadata", async () => {
    const h = harness();
    await h.broker.run(["repo", "view", "Other/Public"]);
    expect(h.calls[0]).toEqual(["repo", "view", "other/public"]);
    expect(h.auth.requests).toHaveLength(0);
    await expect(
      h.broker.run(["repo", "view", "other/public"], "evil/repo"),
    ).rejects.toThrow("Conflicting");
  });
  test("verified-public crossrepo read allowed", async () => {
    const h = harness();
    await h.broker.run(["repo", "view"], "other/public");
    expect(h.auth.requests).toHaveLength(0);
  });
  test("private crossrepo read asks, denial executes nothing", async () => {
    const h = harness({ visibility: "private", approve: false });
    await expect(
      h.broker.run(["repo", "view"], "other/private"),
    ).rejects.toThrow("approval denied");
    expect(h.calls).toHaveLength(0);
  });
  test("crossrepo mutation asks with exact binding and durations", async () => {
    const h = harness();
    await h.broker.run(["issue", "close", "1"], "other/public");
    expect(h.auth.requests[0]?.durations).toEqual([
      "once",
      "session",
      "directory",
    ]);
    expect(h.auth.requests[0]?.exact).toContain("other/public");
  });
  test("same owner/repo with a changed immutable node ID is refused", async () => {
    const h = harness({ idChange: true });
    await expect(h.broker.run(["issue", "close", "1"])).rejects.toThrow(
      "Immutable repository identity changed",
    );
    expect(h.calls).toHaveLength(0);
  });
  test("account switch fails closed", async () => {
    const h = harness({ change: true });
    await expect(h.broker.run(["repo", "view"])).rejects.toThrow("identity");
    expect(h.calls).toHaveLength(0);
  });
  test("fork PR is unsupported instead of guessed identity", async () => {
    const h = harness({ fork: true });
    await expect(h.broker.run(["pr", "ready", "1"])).rejects.toThrow(
      "ambiguous",
    );
  });
  test("merge exact head/base rechecked, one-shot only, no admin", async () => {
    const h = harness();
    await h.broker.run(["pr", "merge", "1", "--squash"]);
    expect(h.auth.requests[0]?.durations).toEqual(["once"]);
    expect(h.auth.requests[0]?.exact).toContain('"base":"' + "b".repeat(40));
    expect(h.calls[0]).toContain("--match-head-commit");
    expect(h.calls[0]).toContain(sha);
    expect(h.calls[0]).not.toContain("--admin");
  });
  test("workflow merge requires an independent non-persisted capability", async () => {
    const h = harness({ workflow: true });
    await h.broker.run(["pr", "merge", "1", "--squash"]);
    expect(h.auth.requests.map((request) => request.group)).toEqual([
      "default_branch_update",
      "workflow_definition_push",
    ]);
    expect(h.auth.requests[1]?.durations).toEqual(["once", "session"]);
    expect(h.auth.requests[1]?.capability).toBe(null);
  });
  test("PR base changed after exact approval refuses merge", async () => {
    const h = harness({ baseChange: true });
    await expect(
      h.broker.run(["pr", "merge", "1", "--squash"]),
    ).rejects.toThrow("identity changed");
    expect(h.calls).toHaveLength(0);
  });
  test("GitHub denial is terminal (no retry/escalation)", async () => {
    const h = harness({ exitCode: 1 });
    await expect(
      h.broker.run(["issue", "close", "1"], "other/repo"),
    ).rejects.toThrow("no privilege escalation");
    expect(h.calls).toHaveLength(1);
  });
  test("duration listing/revocation delegates to shared authority", async () => {
    const h = harness();
    expect(await h.broker.listApprovals()).toEqual(["session-1"]);
    await h.broker.revokeApproval("id");
  });
});

// Real Git object/ref transfer. No host Git config, hooks, credentials or network.
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "github-proof-"));
  const source = path.join(root, "source"),
    remote = path.join(root, "remote.git");
  fs.mkdirSync(source);
  const gitPath = Bun.which("git");
  if (!gitPath) throw Error("Fixture requires Git");
  const git = fs.realpathSync(gitPath);
  function command(cwd: string, args: string[], input?: Uint8Array): Buffer {
    const result = spawnSync(
      git,
      [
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
        input,
        env: {
          PATH: path.dirname(git),
          HOME: root,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (result.status !== 0)
      throw Error(`Fixture setup failed: ${result.stderr}`);
    return result.stdout;
  }
  command(source, ["init", "--initial-branch=trunk", "--template="]);
  fs.writeFileSync(path.join(source, "hello"), "initial");
  command(source, ["add", "."]);
  command(source, ["commit", "-m", "initial"]);
  const initial = command(source, ["rev-parse", "HEAD"]).toString().trim();
  command(root, ["clone", "--bare", "--template=", source, remote]);
  command(remote, ["update-ref", "refs/heads/other-created", initial]);
  function commit(file: string, contents: string) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), contents);
    command(source, ["add", "."]);
    command(source, ["commit", "-m", "change"]);
    return command(source, ["rev-parse", "HEAD"]).toString().trim();
  }
  const auth = authority();
  const python = Bun.which("python3");
  if (!python) throw Error("Host Python required");
  const opts: GitOptions = {
    git,
    python,
    workspace: "owner/repo",
    repositoryId: "REPO_1",
    account: "alice",
    session: "fixture",
    policy,
    approvals: auth.adapter,
    credential: async () => {
      throw Error("Fixture must not request credentials");
    },
  };
  const broker = fixtureGit(opts, remote);
  const pack = (commit: string) =>
    command(
      source,
      ["pack-objects", "--stdout", "--revs"],
      Buffer.from(`${commit}\n`),
    );
  return {
    root,
    remote,
    source,
    command,
    commit,
    initial,
    auth,
    opts,
    broker,
    pack,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
describe("real local Git fixture transfer (not HTTPS/client acceptance)", () => {
  test("fetch exports usable objects; other-created branch FF push allowed", async () => {
    const f = fixture();
    try {
      const fetched = await f.broker.fetch("other-created");
      expect(fetched.commit).toBe(f.initial);
      expect(Buffer.from(fetched.pack).subarray(0, 4).toString()).toBe("PACK");
      const next = f.commit("hello", "next");
      await f.broker.push({
        branch: "other-created",
        old: f.initial,
        commit: next,
        pack: f.pack(next),
      });
      expect(
        f.command(f.remote, ["rev-parse", "other-created"]).toString().trim(),
      ).toBe(next);
      expect(f.auth.requests).toHaveLength(0);
    } finally {
      f.cleanup();
    }
  });
  test("actual default named trunk requires one-shot exact tip/new commit", async () => {
    const f = fixture();
    try {
      const next = f.commit("hello", "next");
      await f.broker.push({
        branch: "trunk",
        old: f.initial,
        commit: next,
        pack: f.pack(next),
      });
      expect(f.auth.requests[0]?.group).toBe("default_branch_update");
      expect(f.auth.requests[0]?.durations).toEqual(["once"]);
      expect(f.auth.requests[0]?.exact).toContain(next);
      expect(f.auth.requests[0]?.exact).toContain(f.initial);
    } finally {
      f.cleanup();
    }
  });
  test("nonstandard current default branch name remains protected", async () => {
    const f = fixture();
    try {
      const name = "_release/β";
      f.command(f.remote, ["update-ref", `refs/heads/${name}`, f.initial]);
      f.command(f.remote, ["symbolic-ref", "HEAD", `refs/heads/${name}`]);
      const next = f.commit("hello", "next");
      await f.broker.push({
        branch: name,
        old: f.initial,
        commit: next,
        pack: f.pack(next),
      });
      expect(f.auth.requests[0]?.group).toBe("default_branch_update");
      expect(f.auth.requests[0]?.durations).toEqual(["once"]);
    } finally {
      f.cleanup();
    }
  });
  test("workflow pushes ask independently", async () => {
    const f = fixture();
    try {
      const next = f.commit(".github/workflows/test.yml", "name: test");
      await f.broker.push({
        branch: "feature",
        old: null,
        commit: next,
        pack: f.pack(next),
      });
      expect(f.auth.requests.map((request) => request.group)).toEqual([
        "workflow_definition_push",
      ]);
    } finally {
      f.cleanup();
    }
  });
  test("denied workflow does not update remote", async () => {
    const f = fixture();
    try {
      const next = f.commit(".github/workflows/test.yml", "name: test");
      const deny = fixtureGit(
        { ...f.opts, approvals: authority(false).adapter },
        f.remote,
      );
      await expect(
        deny.push({
          branch: "feature",
          old: null,
          commit: next,
          pack: f.pack(next),
        }),
      ).rejects.toThrow("approval denied");
      expect(
        f.command(f.remote, ["for-each-ref", "refs/heads/feature"]).length,
      ).toBe(0);
    } finally {
      f.cleanup();
    }
  });
  test("rewinds/non-FF and stale prior tips rejected", async () => {
    const f = fixture();
    try {
      const next = f.commit("hello", "next");
      await f.broker.push({
        branch: "other-created",
        old: f.initial,
        commit: next,
        pack: f.pack(next),
      });
      await expect(
        f.broker.push({
          branch: "other-created",
          old: next,
          commit: f.initial,
          pack: f.pack(f.initial),
        }),
      ).rejects.toThrow();
      await expect(
        f.broker.push({
          branch: "other-created",
          old: f.initial,
          commit: next,
          pack: f.pack(next),
        }),
      ).rejects.toThrow("Prior tip");
    } finally {
      f.cleanup();
    }
  });
  test("default/ref changes during approval invalidate exact authorization", async () => {
    const f = fixture();
    try {
      const next = f.commit("hello", "next");
      const racing = fixtureGit(
        {
          ...f.opts,
          approvals: {
            ...f.auth.adapter,
            authorize: async () => {
              f.command(f.remote, [
                "symbolic-ref",
                "HEAD",
                "refs/heads/other-created",
              ]);
              return true;
            },
          },
        },
        f.remote,
      );
      await expect(
        racing.push({
          branch: "trunk",
          old: f.initial,
          commit: next,
          pack: f.pack(next),
        }),
      ).rejects.toThrow("Remote changed");
      expect(
        f.command(f.remote, ["rev-parse", "trunk"]).toString().trim(),
      ).toBe(f.initial);
    } finally {
      f.cleanup();
    }
  });
  test("same-name replacement repository cannot receive an approved Git push", async () => {
    const f = fixture();
    let lookups = 0;
    try {
      const broker = fixtureGit(f.opts, f.remote, async () =>
        ++lookups > 1 ? "REPO_2" : "REPO_1",
      );
      const next = f.commit("hello", "not new repository");
      await expect(
        broker.push({
          branch: "trunk",
          old: f.initial,
          commit: next,
          pack: f.pack(next),
        }),
      ).rejects.toThrow("Immutable Git repository identity changed");
      expect(
        f.command(f.remote, ["rev-parse", "trunk"]).toString().trim(),
      ).toBe(f.initial);
    } finally {
      f.cleanup();
    }
  });
  test("unknown default refuses all writes", async () => {
    const f = fixture();
    try {
      f.command(f.remote, ["symbolic-ref", "HEAD", "refs/heads/missing"]);
      const next = f.commit("hello", "next");
      await expect(
        f.broker.push({
          branch: "feature",
          old: null,
          commit: next,
          pack: f.pack(next),
        }),
      ).rejects.toThrow("Unknown live default");
    } finally {
      f.cleanup();
    }
  });
  test("pack-only input never runs source hooks/config", async () => {
    const f = fixture();
    try {
      const next = f.commit("hello", "next");
      const sentinel = path.join(f.root, "executed");
      fs.mkdirSync(path.join(f.source, ".git/hooks"));
      fs.writeFileSync(
        path.join(f.source, ".git/hooks/pre-push"),
        `#!/bin/sh\ntouch '${sentinel}'\n`,
        { mode: 0o700 },
      );
      fs.appendFileSync(
        path.join(f.source, ".git/config"),
        "\n[core]\n sshCommand = false\n",
      );
      await f.broker.push({
        branch: "feature",
        old: null,
        commit: next,
        pack: f.pack(next),
      });
      expect(fs.existsSync(sentinel)).toBe(false);
    } finally {
      f.cleanup();
    }
  });
  test("commit and diff views only reachable objects", async () => {
    const f = fixture();
    try {
      const next = f.commit("hello", "next");
      await f.broker.push({
        branch: "feature",
        old: null,
        commit: next,
        pack: f.pack(next),
      });
      expect(
        await f.broker.view({ branch: "feature", commit: next }),
      ).toContain("Fixture");
      expect(
        await f.broker.view({
          branch: "feature",
          commit: next,
          base: f.initial,
        }),
      ).toContain("+next");
      await expect(
        f.broker.view({ branch: "feature", commit: sha }),
      ).rejects.toThrow();
    } finally {
      f.cleanup();
    }
  });
  test("intermediate workflow change cannot hide behind final tree", async () => {
    const f = fixture();
    try {
      f.commit(".github/workflows/test.yml", "name: test");
      f.command(f.source, ["rm", ".github/workflows/test.yml"]);
      f.command(f.source, ["commit", "-m", "remove workflow"]);
      const next = f.command(f.source, ["rev-parse", "HEAD"]).toString().trim();
      expect(
        f.command(f.source, ["diff", "--name-only", f.initial, next]).length,
      ).toBe(0);
      await f.broker.push({
        branch: "feature",
        old: null,
        commit: next,
        pack: f.pack(next),
      });
      expect(f.auth.requests[0]?.group).toBe("workflow_definition_push");
      expect(f.auth.requests[0]?.durations).toEqual(["once", "session"]);
    } finally {
      f.cleanup();
    }
  });
  test("extra protected release branch cannot persist approval", async () => {
    const f = fixture();
    try {
      const next = f.commit("hello", "next");
      await f.broker.push({
        branch: "release",
        old: null,
        commit: next,
        pack: f.pack(next),
      });
      expect(f.auth.requests[0]?.durations).toEqual(["once"]);
    } finally {
      f.cleanup();
    }
  });
  test("malformed pack is rejected without refs", async () => {
    const f = fixture();
    try {
      await expect(
        f.broker.push({
          branch: "feature",
          old: null,
          commit: sha,
          pack: Buffer.from("PACKinvalid-data"),
        }),
      ).rejects.toThrow();
      expect(
        f.command(f.remote, ["for-each-ref", "refs/heads/feature"]).length,
      ).toBe(0);
    } finally {
      f.cleanup();
    }
  });
});

function projectGraphql(query: string, data: Record<string, unknown>) {
  const document = parseGraphql(query);
  const fragments = new Map(
    document.definitions
      .filter((node) => node.kind === "FragmentDefinition")
      .map((node) => [node.name.value, node]),
  );
  function project(selection: SelectionSetNode, value: unknown): unknown {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value))
      return value.map((item) => project(selection, item));
    const source = value as Record<string, unknown>,
      result: Record<string, unknown> = {};
    for (const field of selection.selections) {
      if (field.kind === "FragmentSpread") {
        Object.assign(
          result,
          project(fragments.get(field.name.value)!.selectionSet, source),
        );
        continue;
      }
      if (field.kind === "InlineFragment") {
        Object.assign(result, project(field.selectionSet, source));
        continue;
      }
      const name = field.alias?.value ?? field.name.value,
        raw = source[field.name.value] ?? source[name];
      result[name] = field.selectionSet
        ? project(field.selectionSet, raw)
        : (raw ?? null);
    }
    return result;
  }
  const definition = document.definitions.find(
    (node) => node.kind === "OperationDefinition",
  )!;
  return project(definition.selectionSet, data);
}
async function nativeGhFixture(
  mode: "read" | "write" | "redirect" | "account" | "denied",
  scenario = "",
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-native-fixture-"));
  const key = path.join(root, "key.pem"),
    cert = path.join(root, "cert.pem");
  const openssl = Bun.which("openssl");
  if (!openssl) throw Error("Native gh TLS fixture requires openssl");
  const result = spawnSync(
    openssl,
    [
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
      "subjectAltName=DNS:api.github.com",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  if (result.status !== 0) throw Error("Fixture certificate generation failed");
  const gh =
    process.env.AGENT_SAFE_GH_BIN ??
    "/nix/store/m5l4qsrv58z6q46ysg20gwv4jbb3hvkr-gh-2.93.0/bin/gh";
  const git = Bun.which("git");
  if (!git) throw Error("Git required");
  const version = spawnSync(gh, ["version"], {
    cwd: root,
    env: {
      HOME: root,
      GH_CONFIG_DIR: root,
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_PROMPT_DISABLED: "1",
    },
    encoding: "utf8",
  });
  expect(version.stdout).toContain("2.93.0");
  const routes: string[] = [],
    queries: string[] = [];
  let mutations = 0;
  const json = (value: unknown, status = 200) =>
    Response.json(value, { status });
  const upstream: GithubUpstream = async (request) => {
    routes.push(request.path);
    if (request.path === "/user")
      return json({ login: mode === "account" ? "mallory" : "alice" });
    if (request.path === "/repos/owner/repo")
      return json({
        full_name: "owner/repo",
        node_id: "REPO_1",
        private: false,
        default_branch: scenario === "empty" ? null : "trunk",
      });
    if (request.path === "/repos/owner/repo/branches/trunk")
      return json({ commit: { sha } });
    if (request.path === "/repos/owner/repo/pulls/1/files?per_page=100")
      return json([]);
    if (
      request.path.startsWith("/repos/owner/repo/actions/") ||
      request.path.startsWith("/repos/owner/repo/check-runs/")
    ) {
      const pathname = new URL(request.path, "https://api.github.com").pathname;
      const run = {
        id: 1,
        name: "fixture",
        display_title: "fixture run",
        status: "completed",
        conclusion: "success",
        event: "push",
        workflow_id: 10,
        run_number: 1,
        run_attempt: 1,
        head_branch: "feature",
        head_sha: sha,
        jobs_url: "https://api.github.com/repos/owner/repo/actions/runs/1/jobs",
        html_url: "https://github.com/owner/repo/actions/runs/1",
        head_commit: { message: "fixture" },
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-01-01T00:00:01Z",
      };
      if (pathname.endsWith("/runs")) {
        const response = json({ workflow_runs: [run], total_count: 2 });
        if (
          scenario.includes("pagination") &&
          !new URL(request.path, "https://api.github.com").searchParams.has(
            "page",
          )
        )
          response.headers.set(
            "link",
            `<https://api.github.com/repos/${scenario === "bad-pagination" ? "evil/private" : "owner/repo"}/actions/runs?per_page=2&page=2>; rel="next"`,
          );
        return response;
      }
      if (pathname.endsWith("/runs/1")) return json(run);
      if (pathname.endsWith("/workflows"))
        return json({
          workflows: [
            { id: 10, name: "fixture", path: ".github/workflows/fixture.yml" },
          ],
          total_count: 1,
        });
      if (pathname.endsWith("/workflows/10"))
        return json({
          id: 10,
          name: "fixture",
          path: ".github/workflows/fixture.yml",
        });
      if (pathname.endsWith("/jobs"))
        return json({
          jobs: [
            {
              id: 100,
              run_id: 1,
              name: "fixture",
              status: "completed",
              conclusion: "success",
              steps: [
                {
                  name: "fixture",
                  number: 1,
                  conclusion: "success",
                  status: "completed",
                },
              ],
            },
          ],
          total_count: 1,
        });
      if (pathname.endsWith("/artifacts"))
        return json({ artifacts: [], total_count: 0 });
      if (pathname.endsWith("/annotations")) return json([]);
      if (pathname.endsWith("/logs")) {
        const python = Bun.which("python3");
        if (!python) throw Error("Fixture Python required");
        const zipped = spawnSync(
          python,
          [
            "-I",
            "-c",
            "import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,'w'); z.writestr('0_fixture.txt','2025-01-01T00:00:00Z fixture-log\\n'); z.close(); sys.stdout.buffer.write(b.getvalue())",
          ],
          { maxBuffer: 65536 },
        );
        if (zipped.status !== 0) throw Error("Fixture ZIP generation failed");
        return new Response(new Uint8Array(zipped.stdout), {
          headers: { "content-type": "application/zip" },
        });
      }
      return json({ message: "fixture Actions route not found" }, 404);
    }
    if (request.path === "/repos/owner/repo/pulls/1")
      return request.accept?.includes("diff")
        ? new Response("diff --git a/hello b/hello\n+fixture")
        : json({
            number: 1,
            head: { sha, repo: { full_name: "owner/repo" } },
            base: { sha: "b".repeat(40), repo: { full_name: "owner/repo" } },
          });
    if (request.path === "/repos/owner/repo/readme")
      return json({
        content: Buffer.from("fixture README").toString("base64"),
        encoding: "base64",
      });
    if (request.path !== "/graphql")
      return json({ message: "not fixture route" }, 404);
    if (mode === "redirect")
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      });
    const payload = JSON.parse(Buffer.from(request.body).toString());
    queries.push(payload.query);
    if (/mutation/.test(payload.query)) {
      mutations++;
      if (mode === "denied")
        return json({ errors: [{ message: "not authorized" }] });
      const data: Record<string, unknown> = {};
      const doc = parseGraphql(payload.query);
      const definition = doc.definitions.find(
        (node) => node.kind === "OperationDefinition",
      )!;
      for (const field of definition.selectionSet.selections)
        if (field.kind === "Field") {
          const subject = {
            id: "ISSUE_1",
            number: 1,
            url: "https://github.com/owner/repo/issues/1#issuecomment-2",
          };
          data[field.alias?.value ?? field.name.value] = {
            issue: subject,
            pullRequest: {
              ...subject,
              id: "PR_1",
              url: "https://github.com/owner/repo/pull/1",
            },
            commentEdge: { node: { url: subject.url } },
          };
        }
      return json({ data: projectGraphql(payload.query, data) });
    }
    const issue = {
      id: "ISSUE_1",
      __typename: "Issue",
      number: 1,
      title: "fixture issue",
      body: "fixture body",
      state: scenario.includes("reopen") ? "CLOSED" : "OPEN",
      url: "https://github.com/owner/repo/issues/1",
      author: { login: "alice" },
      createdAt: "2025-01-01T00:00:00Z",
      comments: { totalCount: 0, nodes: [] },
      labels: { nodes: [] },
      assignees: { nodes: [] },
      repository: {
        id: "REPO_1",
        isPrivate: false,
        name: "repo",
        owner: { login: "owner" },
      },
    };
    const pr = {
      ...issue,
      id: "PR_1",
      __typename: "PullRequest",
      title: "fixture PR",
      url: "https://github.com/owner/repo/pull/1",
      headRefName: "feature",
      baseRefName: "trunk",
      headRefOid: sha,
      baseRefOid: "b".repeat(40),
      isDraft: !scenario.includes("merge") && !scenario.includes("--undo"),
      isCrossRepository: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      headRepository: {
        id: "REPO_1",
        isPrivate: false,
        name: "repo",
        owner: { login: "owner" },
      },
      headRepositoryOwner: { login: "owner" },
      reviewRequests: { nodes: [] },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    {
                      __typename: "StatusContext",
                      context: "fixture",
                      state: "SUCCESS",
                      targetUrl: "https://github.com/owner/repo",
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: "" },
                },
              },
            },
          },
        ],
      },
    };
    return json({
      data: projectGraphql(payload.query, {
        repository: {
          id: scenario === "replaced-data" ? "REPO_2" : "REPO_1",
          name: "repo",
          nameWithOwner: "owner/repo",
          owner: { login: "owner", __typename: "Organization" },
          url: "https://github.com/owner/repo",
          description: "fixture",
          visibility: "PUBLIC",
          isPrivate: scenario === "private-data",
          hasIssuesEnabled: true,
          mergeCommitAllowed: true,
          squashMergeAllowed: true,
          rebaseMergeAllowed: true,
          labels: { nodes: [{ id: "LABEL_1", name: "bug" }] },
          assignableUsers: {
            nodes: [{ id: "USER_1", login: "alice", name: "Alice" }],
          },
          defaultBranchRef: { name: "trunk" },
          issue,
          pullRequest: pr,
          issues: {
            nodes: [issue],
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: "" },
          },
          pullRequests: {
            nodes: payload.query.includes("PullRequestForBranch") ? [] : [pr],
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: "" },
          },
        },
        node: pr,
        viewer: { login: "alice", id: "USER_1" },
        PullRequest: { fields: [] },
        StatusCheckRollupContextConnection: { fields: [] },
        WorkflowRun: { fields: [] },
      }),
    });
  };
  const python = Bun.which("python3");
  if (!python) throw Error("Python required");
  const host = fixtureGhTransport(
    {
      gh,
      git,
      python,
      account: "alice",
      credential: async () => ({
        account: "alice",
        username: "alice",
        password: "fixture-not-a-real-token",
      }),
      tls: {
        key: fs.readFileSync(key, "utf8"),
        cert: fs.readFileSync(cert, "utf8"),
        ca: cert,
      },
    },
    upstream,
    (message) => {
      if (process.env.AGENT_SAFE_GH_FIXTURE_DEBUG) console.error(message);
    },
  );
  const auth = authority();
  const broker = new GithubBroker(
    "native-fixture",
    "owner/repo",
    "alice",
    policy,
    host,
    auth.adapter,
    "REPO_1",
  );
  return {
    broker,
    routes,
    queries,
    mutations: () => mutations,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
describe("pinned gh 2.93 offline HTTPS proxy acceptance (no client sandbox integration)", () => {
  for (const args of [
    ["issue", "list"],
    ["issue", "view", "1"],
    ["issue", "create", "--title", "fixture", "--body", "body"],
    ["issue", "edit", "1", "--title", "updated"],
    ["issue", "close", "1"],
    ["issue", "reopen", "1"],
    ["issue", "label", "1", "--add", "bug"],
    ["issue", "assign", "1", "--add", "alice"],
    ["pr", "list"],
    ["pr", "view", "1"],
    ["pr", "comment", "1", "--body", "body"],
    ["pr", "edit", "1", "--title", "updated"],
    ["pr", "ready", "1"],
    ["pr", "ready", "1", "--undo"],
    ["pr", "reviewer", "1", "--add", "alice"],
    ["pr", "merge", "1", "--squash"],
    ["pr", "diff", "1"],
    ["pr", "checks", "1"],
    ["run", "list"],
    ["run", "view", "1"],
    ["run", "log", "1"],
    ["run", "watch", "1", "--exit-status"],
    [
      "pr",
      "create",
      "--title",
      "fixture",
      "--body",
      "body",
      "--head",
      "feature",
      "--base",
      "trunk",
      "--draft",
    ],
  ])
    test(`real gh ${args.join(" ")}`, async () => {
      const f = await nativeGhFixture("write", args.join(" "));
      try {
        const result = await f.broker.run(args);
        expect(result.exitCode).toBe(0);
        expect(f.routes.length).toBeGreaterThan(4);
      } finally {
        f.cleanup();
      }
    });
  test("unknown default does not block routine issues in an empty repository", async () => {
    const f = await nativeGhFixture("write", "empty");
    try {
      await f.broker.run([
        "issue",
        "create",
        "--title",
        "fixture",
        "--body",
        "body",
      ]);
      expect(f.routes.some((route) => route.includes("/branches/"))).toBe(
        false,
      );
    } finally {
      f.cleanup();
    }
  });
  test("real gh REST pagination remains exact-repo scoped", async () => {
    const f = await nativeGhFixture("read", "pagination");
    try {
      await f.broker.run(["run", "list", "--limit", "2"]);
      expect(f.routes.some((route) => route.includes("page=2"))).toBe(true);
    } finally {
      f.cleanup();
    }
  });
  test("REST pagination cannot redirect into another repository", async () => {
    const f = await nativeGhFixture("read", "bad-pagination");
    try {
      await expect(
        f.broker.run(["run", "list", "--limit", "2"]),
      ).rejects.toThrow();
      expect(f.routes.some((route) => route.includes("evil/private"))).toBe(
        false,
      );
    } finally {
      f.cleanup();
    }
  });
  test("real gh repo read through operation-scoped terminating TLS", async () => {
    const f = await nativeGhFixture("read");
    try {
      const result = await f.broker.run(["repo", "view"]);
      expect(result.stdout).toContain("fixture");
      expect(f.routes).toContain("/graphql");
      expect(result.stdout).not.toContain("fixture-not-a-real-token");
    } finally {
      f.cleanup();
    }
  });
  test("real gh comment writes only scoped subject ID and literal body", async () => {
    const f = await nativeGhFixture("write");
    try {
      const result = await f.broker.run([
        "issue",
        "comment",
        "1",
        "--body",
        "- [ ] --repo evil/private\nliteral body",
      ]);
      expect(result.stdout).toContain("issuecomment-2");
      expect(f.mutations()).toBe(1);
    } finally {
      f.cleanup();
    }
  });
  test("actual GraphQL repository ID is bound even if REST metadata kept the old name/ID", async () => {
    const f = await nativeGhFixture("read", "replaced-data");
    try {
      await expect(f.broker.run(["repo", "view"])).rejects.toThrow();
      expect(f.mutations()).toBe(0);
    } finally {
      f.cleanup();
    }
  });
  test("public-read data becoming private is rejected at the GraphQL response boundary", async () => {
    const f = await nativeGhFixture("read", "private-data");
    try {
      await expect(f.broker.run(["repo", "view"])).rejects.toThrow();
    } finally {
      f.cleanup();
    }
  });
  test("upstream redirect rejected before credentials can leave authority", async () => {
    const f = await nativeGhFixture("redirect");
    try {
      await expect(f.broker.run(["repo", "view"])).rejects.toThrow();
      expect(
        f.routes.every(
          (route) => route.startsWith("/") && !route.includes("evil"),
        ),
      ).toBe(true);
    } finally {
      f.cleanup();
    }
  });
  test("authenticated account mismatch blocks real gh before operation", async () => {
    const f = await nativeGhFixture("account");
    try {
      await expect(f.broker.run(["repo", "view"])).rejects.toThrow(
        "account changed",
      );
      expect(f.routes).toEqual(["/user"]);
    } finally {
      f.cleanup();
    }
  });
  test("real gh upstream mutation denial is terminal, no admin retry", async () => {
    const f = await nativeGhFixture("denied");
    try {
      await expect(
        f.broker.run(["issue", "comment", "1", "--body", "hello fixture"]),
      ).rejects.toThrow();
      expect(f.mutations()).toBe(1);
    } finally {
      f.cleanup();
    }
  });
});
describe("pinned Git smart HTTPS transfer fixture", () => {
  async function server(f: ReturnType<typeof fixture>, mode = "normal") {
    const key = path.join(f.root, "key.pem"),
      cert = path.join(f.root, "cert.pem");
    const openssl = Bun.which("openssl");
    if (!openssl) throw Error("openssl required");
    const generated = spawnSync(
      openssl,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=github.com",
        "-addext",
        "subjectAltName=DNS:github.com",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    if (generated.status !== 0)
      throw Error("Fixture certificate generation failed");
    const git =
      process.env.AGENT_SAFE_GIT_BIN ??
      "/nix/store/mgh163i8h0c6xh46wa5hw0rxn62bqvml-git-2.51.2/bin/git";
    f.command(f.remote, ["config", "http.receivepack", "true"]);
    const child = Bun.spawn(
      [
        process.execPath,
        path.resolve("scripts/agent-safe/github/fixtures/http-server.ts"),
        git,
        f.root,
        key,
        cert,
        mode,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    const port = Number(new TextDecoder().decode(ready.value).trim());
    if (!Number.isInteger(port) || port < 1) {
      child.kill();
      throw Error("Fixture TLS server failed to start");
    }
    return {
      broker: fixtureHttpsGit(
        { ...f.opts, git },
        `http://127.0.0.1:${port}`,
        cert,
      ),
      async close() {
        child.kill();
        await child.exited;
        await reader.cancel();
      },
    };
  }
  test("actual HTTPS fetch/import and gated FF push (no live GitHub)", async () => {
    const f = fixture();
    const host = await server(f);
    try {
      const fetched = await host.broker.fetch("other-created");
      expect(fetched.commit).toBe(f.initial);
      const next = f.commit("hello", "network transfer");
      await host.broker.push({
        branch: "other-created",
        old: f.initial,
        commit: next,
        pack: f.pack(next),
      });
      expect(
        f.command(f.remote, ["rev-parse", "other-created"]).toString().trim(),
      ).toBe(next);
      const workflow = f.commit(".github/workflows/ci.yml", "name: fixture");
      await host.broker.push({
        branch: "trunk",
        old: f.initial,
        commit: workflow,
        pack: f.pack(workflow),
      });
      expect(f.auth.requests.map((request) => request.group)).toEqual([
        "default_branch_update",
        "workflow_definition_push",
      ]);
    } finally {
      await host.close();
      f.cleanup();
    }
  });
  test("HTTPS remote redirect cannot escape bound repository", async () => {
    const f = fixture();
    const host = await server(f, "redirect");
    try {
      await expect(host.broker.fetch("trunk")).rejects.toThrow();
    } finally {
      await host.close();
      f.cleanup();
    }
  });
});

describe("native Git remote-helper request transport (local fixture, not client isolation)", () => {
  test("familiar HTTPS-origin Git push/fetch uses only scoped packets; force/tags denied", async () => {
    const f = fixture();
    const seen: string[] = [];
    const bin = path.join(f.root, "bin");
    fs.mkdirSync(bin);
    const entry = `#!${process.execPath}\nimport {runRemoteHelper} from ${JSON.stringify(path.resolve("scripts/agent-safe/github/git-remote.ts"))};\ntry { await runRemoteHelper(); } catch { console.error('Scoped Git operation refused'); process.exitCode=1; }\n`;
    fs.writeFileSync(path.join(bin, "git-remote-agent-safe"), entry, {
      mode: 0o700,
    });
    const git =
      process.env.AGENT_SAFE_GIT_BIN ??
      "/nix/store/mgh163i8h0c6xh46wa5hw0rxn62bqvml-git-2.51.2/bin/git";
    const config = path.join(f.root, "guest.gitconfig");
    fs.writeFileSync(
      config,
      '[url "agent-safe::owner/repo"]\n    insteadOf = https://github.com/owner/repo.git\n',
      { mode: 0o600 },
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        try {
          const body = await request.json();
          if (
            new URL(request.url).pathname !== "/github" ||
            body.session !== "fixture-session" ||
            body.repository !== "owner/repo"
          )
            return new Response(null, { status: 403 });
          seen.push(body.kind);
          if (body.kind === "git-refs")
            return Response.json(await f.broker.refs(request.signal));
          if (body.kind === "git-fetch") {
            const result = await f.broker.fetch(body.branch, request.signal);
            return Response.json({
              commit: result.commit,
              pack: Buffer.from(result.pack).toString("base64"),
            });
          }
          if (
            body.kind === "git-push" &&
            typeof body.pack === "string" &&
            body.pack.length <= 11184812
          ) {
            await f.broker.push(
              {
                branch: body.branch,
                old: body.old,
                commit: body.commit,
                pack: Buffer.from(body.pack, "base64"),
              },
              request.signal,
            );
            return Response.json({ ok: true });
          }
          return new Response(null, { status: 403 });
        } catch {
          return new Response(null, { status: 403 });
        }
      },
    });
    async function client(cwd: string, args: string[]) {
      const child = Bun.spawn(
        [git, "-c", "core.hooksPath=/dev/null", ...args],
        {
          cwd,
          env: {
            PATH: `${bin}:${path.dirname(git)}`,
            HOME: f.root,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: config,
            GIT_ALLOW_PROTOCOL: "agent-safe",
            GIT_TERMINAL_PROMPT: "0",
            AGENT_SAFE_GIT_BIN: git,
            AGENT_SAFE_REPOSITORY: "owner/repo",
            AGENT_SAFE_REQUEST_PORT: String(server.port),
            AGENT_SAFE_SESSION: "fixture-session",
          },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, status] = await Promise.all([
        readBoundedBody(child.stdout, 1024 * 1024),
        readBoundedBody(child.stderr, 1024 * 1024),
        child.exited,
      ]);
      if (process.env.AGENT_SAFE_GH_FIXTURE_DEBUG && status !== 0)
        console.error(stderr.toString());
      return { stdout, stderr, status };
    }
    try {
      f.command(f.source, [
        "remote",
        "add",
        "scoped",
        "https://github.com/owner/repo.git",
      ]);
      const next = f.commit("hello", "through native helper");
      expect(
        (
          await client(f.source, [
            "push",
            "scoped",
            "HEAD:refs/heads/other-created",
          ])
        ).status,
      ).toBe(0);
      expect(
        f.command(f.remote, ["rev-parse", "other-created"]).toString().trim(),
      ).toBe(next);
      expect(
        (await client(f.source, ["push", "scoped", "HEAD:refs/heads/trunk"]))
          .status,
      ).toBe(0);
      expect(f.auth.requests[0]?.durations).toEqual(["once"]);
      const fetched = path.join(f.root, "fetched");
      f.command(f.root, ["init", "--template=", fetched]);
      f.command(fetched, [
        "remote",
        "add",
        "scoped",
        "https://github.com/owner/repo.git",
      ]);
      expect(
        (await client(fetched, ["fetch", "scoped", "other-created"])).status,
      ).toBe(0);
      expect(
        f.command(fetched, ["rev-parse", "FETCH_HEAD"]).toString().trim(),
      ).toBe(next);
      const pushed = seen.filter((kind) => kind === "git-push").length;
      const later = f.commit("hello", "must not force");
      expect(
        (
          await client(f.source, [
            "push",
            "--force",
            "scoped",
            "HEAD:refs/heads/other-created",
          ])
        ).status,
      ).not.toBe(0);
      expect(
        (
          await client(f.source, [
            "push",
            "--dry-run",
            "scoped",
            "HEAD:refs/heads/other-created",
          ])
        ).status,
      ).not.toBe(0);
      expect(
        (
          await client(f.source, [
            "push",
            "scoped",
            ":refs/heads/other-created",
          ])
        ).status,
      ).not.toBe(0);
      f.command(f.source, ["tag", "v1", later]);
      expect(
        (await client(f.source, ["push", "scoped", "refs/tags/v1"])).status,
      ).not.toBe(0);
      expect(seen.filter((kind) => kind === "git-push")).toHaveLength(pushed);
      expect(
        f.command(f.remote, ["rev-parse", "other-created"]).toString().trim(),
      ).toBe(next);
      expect(f.command(f.remote, ["for-each-ref", "refs/tags"]).length).toBe(0);
      expect(seen).toContain("git-fetch");
    } finally {
      server.stop(true);
      f.cleanup();
    }
  });
});

describe("shared approval authority and real fixture TOML persistence", () => {
  test("request channel cancellation denies pending GitHub grant and execution", async () => {
    const shared = createCapabilityAuthority({
      session: "cancel",
      account: "alice",
      client: "pi",
      project: "fixture",
      root: "/fixture",
      now: () => 0,
      directoryGrants: [],
    });
    const asked = Promise.withResolvers<void>();
    const transport = harness();
    const adapter: ApprovalAuthority = {
      ...shared.authority,
      authorize(request, signal) {
        const result = shared.authority.authorize(request, signal);
        asked.resolve();
        return result;
      },
    };
    const broker = new GithubBroker(
      "cancel",
      "owner/repo",
      "alice",
      { ...policy, groups: { ...policy.groups, issues: "ask" } },
      transport.host,
      adapter,
      "REPO_1",
    );
    const controller = new AbortController();
    try {
      const operation = broker.run(
        ["issue", "close", "1"],
        undefined,
        "",
        controller.signal,
      );
      await asked.promise;
      const binding = shared.host.pending()[0]!;
      controller.abort();
      await expect(operation).rejects.toThrow();
      expect(await shared.host.decide(binding, "session")).toBe(false);
      expect(await broker.listApprovals()).toEqual([]);
      expect(transport.calls).toHaveLength(0);
    } finally {
      await shared.host.close();
    }
  });
  test("request channel cancellation cannot update a real Git ref after approval", async () => {
    const f = fixture();
    const shared = createCapabilityAuthority({
      session: "fixture",
      account: "alice",
      client: "pi",
      project: "fixture",
      root: f.root,
      now: () => 0,
      directoryGrants: [],
    });
    const asked = Promise.withResolvers<void>();
    const adapter: ApprovalAuthority = {
      ...shared.authority,
      authorize(request, signal) {
        const result = shared.authority.authorize(request, signal);
        asked.resolve();
        return result;
      },
    };
    const broker = fixtureGit({ ...f.opts, approvals: adapter }, f.remote);
    const controller = new AbortController();
    try {
      const next = f.commit("hello", "not pushed");
      const operation = broker.push(
        { branch: "trunk", old: f.initial, commit: next, pack: f.pack(next) },
        controller.signal,
      );
      await asked.promise;
      const binding = shared.host.pending()[0]!;
      controller.abort();
      await expect(operation).rejects.toThrow();
      expect(await shared.host.decide(binding, "once")).toBe(false);
      expect(
        f.command(f.remote, ["rev-parse", "trunk"]).toString().trim(),
      ).toBe(f.initial);
    } finally {
      await shared.host.close();
      f.cleanup();
    }
  });
  for (const duration of ["once", "session", "directory"] as const)
    test(`broker ${duration} approval/list/revoke`, async () => {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "gh-authority-"));
      const home = path.join(scratch, "home"),
        root = path.join(scratch, "project"),
        config = path.join(home, ".config/agent-safe/config.toml");
      fs.mkdirSync(root);
      fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
      fs.chmodSync(path.join(home, ".config"), 0o700);
      fs.chmodSync(home, 0o700);
      fs.writeFileSync(
        config,
        "# fixture comment\n[github]\nenabled = true\n",
        { mode: 0o600 },
      );
      const persistence = tomlPersistence({
        python:
          process.env.APPROVALS_PYTHON ??
          "/nix/store/6434pdz2i2plxrd1kndl8cbpwwqx4h2x-python3-3.13.12-env/bin/python3",
        home,
        configPath: config,
        root,
        project: null,
      });
      const shared = createCapabilityAuthority({
        session: "shared",
        account: "alice",
        client: "pi",
        project: "fixture",
        root,
        now: () => 0,
        directoryGrants: [],
        persistence,
      });
      let asked = Promise.withResolvers<void>();
      const adapter: ApprovalAuthority = {
        ...shared.authority,
        authorize(request) {
          const result = shared.authority.authorize(request);
          asked.resolve();
          return result;
        },
      };
      const host = harness().host;
      const broker = new GithubBroker(
        "shared",
        "owner/repo",
        "alice",
        { ...policy, groups: { ...policy.groups, issues: "ask" } },
        host,
        adapter,
        "REPO_1",
      );
      try {
        const first = broker.run(["issue", "close", "1"]);
        await asked.promise;
        const binding = shared.host.pending()[0]!;
        const prompt = await shared.host.prepare(binding);
        expect(prompt?.durations).toContain(duration);
        expect(await shared.host.decide(binding, duration)).toBe(true);
        await first;
        if (duration === "once") {
          asked = Promise.withResolvers<void>();
          const second = broker.run(["issue", "close", "1"]);
          await asked.promise;
          const pending = shared.host.pending()[0]!;
          await shared.host.decide(pending, "deny");
          await expect(second).rejects.toThrow("approval denied");
          expect(await broker.listApprovals()).toEqual([]);
        } else {
          await broker.run(["issue", "close", "1"]);
          expect(shared.host.pending()).toHaveLength(0);
          const grants = (await broker.listApprovals()) as {
            id: string;
            duration: string;
          }[];
          expect(grants[0]?.duration).toBe(duration);
          if (duration === "directory") {
            expect(fs.readFileSync(config, "utf8")).toContain("issues");
            await broker.run(["issue", "close", "2"]);
            expect(shared.host.pending()).toHaveLength(0);
          }
          await broker.revokeApproval(grants[0]!.id);
          expect(await broker.listApprovals()).toEqual([]);
          if (duration === "directory")
            expect(fs.readFileSync(config, "utf8")).not.toContain(
              'capabilities = ["issues"]',
            );
        }
        expect(fs.readFileSync(config, "utf8")).toContain("# fixture comment");
      } finally {
        await shared.host.close();
        fs.rmSync(scratch, { recursive: true, force: true });
      }
    });
});
describe("fixed host service resource/IPC composition", () => {
  test("real transient service verifies before native gh/Git HTTPS and kills detached descendants on cancellation", async () => {
    const f = fixture();
    const meta = JSON.parse(
      fs.readFileSync(
        process.env.AGENT_SAFE_HOST_TOOLS ??
          "/nix/store/85rwwzdfhnx58594d49jwj2498ppckf1-agent-safe/share/agent-safe/host-tools.json",
        "utf8",
      ),
    );
    const tools = {
      bun: process.execPath,
      python: meta.python as string,
      gh: meta.gh as string,
      git: meta.git as string,
      systemdRun: meta.systemdRun as string,
      systemctl: meta.systemctl as string,
    };
    const key = path.join(f.root, "key.pem"),
      cert = path.join(f.root, "cert.pem");
    const openssl = Bun.which("openssl");
    if (!openssl) throw Error("Fixture TLS needs OpenSSL");
    const generated = spawnSync(
      openssl,
      [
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
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    if (generated.status !== 0) throw Error("Fixture TLS failed");
    f.command(f.remote, ["config", "http.receivepack", "true"]);
    const server = Bun.spawn(
      [
        process.execPath,
        path.resolve("scripts/agent-safe/github/fixtures/http-server.ts"),
        tools.git,
        f.root,
        key,
        cert,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    const reader = server.stdout.getReader(),
      ready = await reader.read();
    const port = Number(new TextDecoder().decode(ready.value).trim());
    if (!Number.isInteger(port) || port < 1) {
      server.kill();
      throw Error("Fixture Git TLS server unavailable");
    }
    let shared: ReturnType<typeof createCapabilityAuthority> | undefined;
    let asked = Promise.withResolvers<void>();
    const options: GithubHostOptions = {
      tools,
      budget: { cpuPercent: 100, memoryBytes: 1024 ** 3, tasks: 256 },
      launch: {
        session: "service-fixture",
        workspace: "owner/repo",
        policy: { ...policy, groups: { ...policy.groups, issues: "ask" } },
        ghConfigDirectory: path.join(f.root, "not-a-real-auth-store"),
        tls: {
          key: fs.readFileSync(key, "utf8"),
          cert: fs.readFileSync(cert, "utf8"),
          ca: cert,
        },
      },
      authority(identity: { account: string }) {
        shared = createCapabilityAuthority({
          session: "service-fixture",
          account: identity.account,
          root: f.root,
          client: "pi",
          project: "fixture",
          now: () => 0,
          directoryGrants: [],
        });
        return {
          ...shared.authority,
          authorize(request: ApprovalRequest, signal?: AbortSignal) {
            const pending = shared!.authority.authorize(request, signal);
            asked.resolve();
            return pending;
          },
        };
      },
    };
    let service:
      Awaited<ReturnType<typeof fixtureBoundedGithubService>> | undefined;
    try {
      await expect(createBoundedGithubService(options)).rejects.toThrow(
        "immutable Nix package",
      );
      service = await fixtureBoundedGithubService(options, {
        gitProxy: `http://127.0.0.1:${port}`,
        gitCa: cert,
      });
      expect(service.identity).toEqual({
        repository: "owner/repo",
        repositoryId: "REPO_1",
        account: "alice",
      });
      const result = (await service.handle({
        session: "service-fixture",
        kind: "gh",
        argv: ["repo", "view"],
      })) as { stdout: string };
      expect(result.stdout).toContain("bounded worker fixture");
      const proof = service.lastProof()!;
      expect(proof.limits.cpu).toBe("100000 100000");
      expect(proof.limits.memory).toBe(String(1024 ** 3));
      expect(proof.limits.swap).toBe("0");
      const next = f.commit("hello", "bounded unit HTTPS push");
      await service.handle({
        session: "service-fixture",
        repository: "owner/repo",
        kind: "git-push",
        branch: "other-created",
        old: f.initial,
        commit: next,
        pack: f.pack(next).toString("base64"),
      });
      expect(
        f.command(f.remote, ["rev-parse", "other-created"]).toString().trim(),
      ).toBe(next);
      asked = Promise.withResolvers<void>();
      const protectedPush = service.git.push({
        branch: "trunk",
        old: f.initial,
        commit: next,
        pack: f.pack(next),
      });
      await asked.promise;
      const exactBinding = shared!.host.pending()[0]!,
        prompt = await shared!.host.prepare(exactBinding);
      expect(prompt?.durations).toEqual(["once"]);
      expect(prompt?.exact).toContain("REPO_1");
      expect(await shared!.host.decide(exactBinding, "once")).toBe(true);
      await protectedPush;
      expect(
        f.command(f.remote, ["rev-parse", "trunk"]).toString().trim(),
      ).toBe(next);
      const fetched = (await service.handle({
        session: "service-fixture",
        repository: "owner/repo",
        kind: "git-fetch",
        branch: "other-created",
      })) as { commit: string };
      expect(fetched.commit).toBe(next);
      await expect(
        service.handle({
          session: "service-fixture",
          kind: "decision",
          approved: true,
        }),
      ).rejects.toThrow("request-only");
      const controller = new AbortController();
      asked = Promise.withResolvers<void>();
      const pending = service.broker.run(
        ["issue", "comment", "1", "--body", "waiting"],
        undefined,
        "",
        controller.signal,
      );
      await asked.promise;
      const active = service.lastProof()!;
      const processes = path.join(
        "/sys/fs/cgroup",
        active.limits.cgroup,
        "cgroup.procs",
      );
      expect(
        fs.readFileSync(processes, "utf8").trim().split("\n").length,
      ).toBeGreaterThanOrEqual(3);
      controller.abort();
      await expect(pending).rejects.toThrow();
      const cgroupText = (file: string) => {
        try {
          return fs.readFileSync(file, "utf8").trim();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
          throw error;
        }
      };
      expect(cgroupText(processes)).toBe("");
      expect(shared!.host.pending()).toHaveLength(0);
      server.stdin.write("hold\n");
      await server.stdin.flush();
      expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe(
        "holding",
      );
      const input = new PassThrough();
      let aborted = false,
        replies = 0;
      const channel = serveGithubChannel(
        input,
        async () => {
          replies++;
        },
        async (body, signal) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
            },
            { once: true },
          );
          return service!.handleJson(body, signal);
        },
      );
      input.write(
        JSON.stringify({
          session: "service-fixture",
          repository: "owner/repo",
          kind: "git-refs",
        }) + "\n",
      );
      expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe(
        "request",
      );
      const blockedProof = service.lastProof()!,
        blockedProcesses = path.join(
          "/sys/fs/cgroup",
          blockedProof.limits.cgroup,
          "cgroup.procs",
        ),
        members = cgroupText(blockedProcesses).split("\n");
      expect(members.length).toBeGreaterThanOrEqual(4);
      expect(
        members.some((pid) => {
          try {
            return fs.readFileSync(`/proc/${pid}/comm`, "utf8").includes("git");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
              return false;
            throw error;
          }
        }),
      ).toBe(true);
      input.end();
      await channel.closed;
      expect(aborted).toBe(true);
      expect(replies).toBe(0);
      expect(cgroupText(blockedProcesses)).toBe("");
    } finally {
      await service?.close();
      await shared?.host.close();
      server.kill();
      await server.exited;
      await reader.cancel();
      f.cleanup();
    }
  });
  test("kernel readback ceilings and typed request surface fail closed", () => {
    expect(() => workerBudget({ cpuPercent: 201 })).toThrow();
    expect(() =>
      verifyWorkerReadback(
        {
          cgroup: "/unit",
          cpu: "max 100000",
          memory: "4294967296",
          swap: "0",
          tasks: "256",
        },
        workerBudget(),
      ),
    ).toThrow();
    expect(() =>
      githubRequest(
        { session: "other", kind: "gh", argv: ["repo", "view"] },
        "fixed",
        "owner/repo",
      ),
    ).toThrow();
    expect(() =>
      githubRequest(
        { session: "fixed", repository: "evil/repo", kind: "git-refs" },
        "fixed",
        "owner/repo",
      ),
    ).toThrow();
    for (const kind of ["identity", "approval", "decision", "connect", "exec"])
      expect(() =>
        githubRequest({ session: "fixed", kind }, "fixed", "owner/repo"),
      ).toThrow();
    const operation = parseGh(["issue", "close", "1"]);
    const request: ApprovalRequest = {
      session: "fixed",
      account: "alice",
      repository: "owner/repo",
      group: "issues",
      capability: "issues",
      durations: ["once", "session", "directory"],
      reason: "",
      exact: JSON.stringify({
        repo: "owner/repo",
        repositoryId: "REPO_1",
        visibility: "public",
        operation,
      }),
    };
    const launch = {
        session: "fixed",
        workspace: "owner/repo",
        policy,
        ghConfigDirectory: "/unused",
        tls: { key: "", cert: "", ca: "/unused" },
      },
      identity = {
        repository: "owner/repo",
        repositoryId: "REPO_1",
        account: "alice",
      },
      pins = new Map([["owner/repo", "REPO_1"]]);
    validateWorkerApproval(
      request,
      { kind: "gh", argv: ["issue", "close", "1"] },
      launch,
      identity,
      pins,
    );
    expect(() =>
      validateWorkerApproval(
        request,
        { kind: "gh", argv: ["issue", "close", "2"] },
        launch,
        identity,
        pins,
      ),
    ).toThrow();
    expect(() =>
      validateWorkerApproval(
        { ...request, capability: "workspace_branch_push" },
        { kind: "gh", argv: ["issue", "close", "1"] },
        launch,
        identity,
        pins,
      ),
    ).toThrow();
  });
});

describe("immutable GitHub repository metadata", () => {
  test("fixed canonical API route and node ID, no redirect", async () => {
    let target = "";
    const id = await lookupRepositoryId(
      "Owner/Repo",
      "fixture-not-real",
      async (url, init) => {
        target = url;
        expect(init.redirect).toBe("manual");
        return Response.json({ full_name: "owner/repo", node_id: "REPO_1" });
      },
    );
    expect(id).toBe("REPO_1");
    expect(target).toBe("https://api.github.com/repos/owner/repo");
    await expect(
      lookupRepositoryId(
        "owner/repo",
        "fixture",
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example" },
          }),
      ),
    ).rejects.toThrow("redirected");
    await expect(
      lookupRepositoryId("owner/repo", "fixture", async () =>
        Response.json({ full_name: "other/repo", node_id: "REPO_1" }),
      ),
    ).rejects.toThrow("Canonical repository changed");
  });
});

describe("actual pinned gh credential protocol with fixture auth only", () => {
  test("trusted native files reject project hardlink aliases before credential lookup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-credential-metadata-"));
    const hosts = path.join(root, "hosts.yml");
    const config = path.join(root, "config.yml");
    const alias = path.join(root, "project-alias");
    const options = { gh: "/nix/store/fixture/bin/gh", configDirectory: root, cwd: root };
    try {
      fs.writeFileSync(hosts, "fixture only", { mode: 0o600 });
      expect(() => ghCredential(options)).not.toThrow();
      fs.linkSync(hosts, alias);
      expect(() => ghCredential(options)).toThrow("Unsafe host gh credential/config file");
      fs.unlinkSync(alias);
      fs.chmodSync(hosts, 0o660);
      expect(() => ghCredential(options)).toThrow("Unsafe host gh credential/config file");
      fs.chmodSync(hosts, 0o600);
      fs.symlinkSync(path.join(root, "future-project-file"), config);
      expect(() => ghCredential(options)).toThrow("Unsafe host gh credential/config file");
      fs.unlinkSync(config);
      fs.writeFileSync(config, "version: 1", { mode: 0o600 });
      fs.linkSync(config, alias);
      expect(() => ghCredential(options)).toThrow("Unsafe host gh credential/config file");
      fs.unlinkSync(alias);
      expect(() => ghCredential(options)).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  test("helper reads only fixture auth and returns four scoped fields", () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "gh-credential-fixture-"),
    );
    try {
      const gh =
        process.env.AGENT_SAFE_GH_BIN ??
        "/nix/store/m5l4qsrv58z6q46ysg20gwv4jbb3hvkr-gh-2.93.0/bin/gh";
      fs.writeFileSync(
        path.join(root, "hosts.yml"),
        "github.com:\n    user: alice\n    oauth_token: fixture-not-a-real-token\n    git_protocol: https\n",
        { mode: 0o600 },
      );
      const env = {
        HOME: root,
        GH_CONFIG_DIR: root,
        GH_HOST: "github.com",
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
      };
      const command = ["auth", "git-credential", "get"];
      const output = spawnSync(gh, command, {
        cwd: root,
        env,
        input: "protocol=https\nhost=github.com\nusername=alice\n\n",
        encoding: "utf8",
        maxBuffer: 65536,
      });
      expect(output.status).toBe(0);
      expect(parseGhCredential(output.stdout)).toEqual({
        username: "alice",
        password: "fixture-not-a-real-token",
      });
      expect(command.join(" ")).not.toContain("fixture-not-a-real-token");
      const wrong = spawnSync(gh, command, {
        cwd: root,
        env,
        input: "protocol=https\nhost=github.com\nusername=bob\n\n",
        encoding: "utf8",
        maxBuffer: 65536,
      });
      expect(wrong.status).not.toBe(0);
      expect(wrong.stdout).toBe("");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  test("credential parser rejects alternate authority or extra protocol fields", () => {
    for (const value of [
      "protocol=ssh\nhost=github.com\nusername=alice\npassword=fixture\n",
      "protocol=https\nhost=evil.example\nusername=alice\npassword=fixture\n",
      "protocol=https\nhost=github.com\nusername=alice\npassword=fixture\nextra=bad\n",
    ])
      expect(() => parseGhCredential(value)).toThrow();
  });
});
describe("bounded host worker subprocess", () => {
  test("file-size resource bound catches oversized fetched packs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-limit-"));
    try {
      const python = Bun.which("python3");
      if (!python) throw Error("Python required");
      const file = path.join(root, "large-pack");
      const result = spawnSync(
        python,
        [
          "-I",
          "-S",
          path.resolve("scripts/agent-safe/github/limits.py"),
          python,
          "-I",
          "-S",
          "-c",
          "import sys; f=open(sys.argv[1],'wb'); f.write(b'x'*(33*1024*1024)); f.close()",
          file,
        ],
        { stdio: "ignore" },
      );
      expect(result.status).not.toBe(0);
      expect(fs.statSync(file).size).toBeLessThanOrEqual(32 * 1024 * 1024);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
describe("guest GitHub FIFO relay (no host authority)", () => {
  test("real FIFO >7MiB response, strict request-only endpoint, cancellation EOF permanently closes lane", async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "agent-safe-github-relay-"),
    );
    const meta = JSON.parse(
      fs.readFileSync(
        process.env.AGENT_SAFE_HOST_TOOLS ??
          "/nix/store/85rwwzdfhnx58594d49jwj2498ppckf1-agent-safe/share/agent-safe/host-tools.json",
        "utf8",
      ),
    );
    const requests = path.join(root, "requests"),
      responses = path.join(root, "responses");
    const made = spawnSync(
      meta.python,
      [
        "-I",
        "-S",
        "-c",
        "import os,sys; [os.mkfifo(name,0o600) for name in sys.argv[1:]]",
        requests,
        responses,
      ],
      { env: {}, cwd: root },
    );
    if (made.status !== 0) {
      fs.rmSync(root, { recursive: true, force: true });
      throw Error("Fixture FIFO creation failed");
    }
    const requestAnchor = fs.openSync(requests, fs.constants.O_RDWR),
      responseAnchor = fs.openSync(responses, fs.constants.O_RDWR);
    const requestRead = fs.openSync(requests, fs.constants.O_RDONLY),
      requestWrite = fs.openSync(requests, fs.constants.O_WRONLY),
      responseRead = fs.openSync(responses, fs.constants.O_RDONLY),
      responseWrite = fs.openSync(responses, fs.constants.O_WRONLY);
    fs.closeSync(requestAnchor);
    fs.closeSync(responseAnchor);
    expect(fs.fstatSync(requestRead).isFIFO()).toBe(true);
    const peer = spawn(
      meta.python,
      [
        "-I",
        "-S",
        path.resolve("scripts/agent-safe/github/fixtures/relay-peer.py"),
      ],
      {
        env: {},
        cwd: root,
        stdio: ["ignore", "pipe", "pipe", requestRead, responseWrite],
      },
    );
    fs.closeSync(requestRead);
    fs.closeSync(responseWrite);
    const held = Promise.withResolvers<void>(),
      eof = Promise.withResolvers<void>();
    let received = 0;
    const lines = createInterface({ input: peer.stdout! });
    lines.on("line", (line) => {
      if (line.startsWith("request ")) received = Number(line.slice(8));
      if (line === "held") held.resolve();
      if (line === "eof") eof.resolve();
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      peer.on("error", reject);
      peer.on("exit", resolve);
    });
    const large = Buffer.alloc(6 * 1024 ** 2, 65).toString("base64");
    let relay: Awaited<ReturnType<typeof startGithubRelayFd>> | undefined;
    try {
      relay = await startGithubRelayFd({
        session: "fifo-session",
        readFd: responseRead,
        writeFd: requestWrite,
      });
      const post = (value: unknown, signal?: AbortSignal, suffix = "/github") =>
        fetch(`http://127.0.0.1:${relay!.port}${suffix}`, {
          method: "POST",
          body: JSON.stringify(value),
          signal,
        });
      for (const kind of [
        "approval",
        "decision",
        "identity",
        "exec",
        "connect",
      ])
        expect((await post({ session: "fifo-session", kind })).status).toBe(
          403,
        );
      expect(
        (await post({ session: "wrong", kind: "gh", argv: ["repo", "view"] }))
          .status,
      ).toBe(403);
      expect(
        (
          await post({
            session: "fifo-session",
            kind: "gh",
            argv: ["api", "user"],
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await post(
            { session: "fifo-session", kind: "gh", argv: ["repo", "view"] },
            undefined,
            "/approval",
          )
        ).status,
      ).toBe(403);
      expect(received).toBe(0);
      const gh = await post({
        session: "fifo-session",
        kind: "gh",
        argv: ["repo", "view"],
      });
      expect(await gh.json()).toEqual({ stdout: "FIFO fixture", exitCode: 0 });
      const git = await post({
        session: "fifo-session",
        repository: "owner/repo",
        kind: "git-fetch",
        branch: "feature",
      });
      expect(((await git.json()) as { pack: string }).pack.length).toBe(
        large.length,
      );
      const pack = Buffer.alloc(6 * 1024 ** 2);
      pack.write("PACK");
      expect(
        await (
          await post({
            session: "fifo-session",
            repository: "owner/repo",
            kind: "git-push",
            branch: "feature",
            old: "a".repeat(40),
            commit: "b".repeat(40),
            pack: pack.toString("base64"),
          })
        ).json(),
      ).toEqual({ ok: true });
      const controller = new AbortController(),
        cancelled = post(
          {
            session: "fifo-session",
            kind: "gh",
            argv: ["issue", "comment", "1", "--body", "waiting"],
          },
          controller.signal,
        );
      const cancellation = cancelled.then(
        () => "resolved",
        (error) => (error as Error).name,
      );
      await held.promise;
      controller.abort();
      expect(await cancellation).toBe("AbortError");
      await eof.promise;
      expect(received).toBe(4);
      expect(
        (
          await post({
            session: "fifo-session",
            kind: "gh",
            argv: ["repo", "view"],
          })
        ).status,
      ).toBe(403);
      expect(received).toBe(4);
    } finally {
      await relay?.close();
      peer.kill();
      await exited;
      lines.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  test("host EOF aborts a handler that cannot settle until cancellation", async () => {
    const input = new PassThrough(),
      entered = Promise.withResolvers<void>();
    let aborted = false,
      writes = 0;
    const channel = serveGithubChannel(
      input,
      async () => {
        writes++;
      },
      async (_body, signal) => {
        entered.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          ),
        );
        return Buffer.from("{}");
      },
    );
    try {
      input.write("{}\n");
      await entered.promise;
      input.end();
      await channel.closed;
      expect(aborted).toBe(true);
      expect(writes).toBe(0);
    } finally {
      await channel.close();
    }
  });
  test("host queue is bounded to two and oversized partial frames never reach a handler", async () => {
    const input = new PassThrough(),
      entered = Promise.withResolvers<void>();
    let calls = 0;
    const channel = serveGithubChannel(
      input,
      async () => {},
      async (_body, signal) => {
        calls++;
        entered.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return Buffer.from("{}");
      },
    );
    try {
      input.write("{}\n");
      await entered.promise;
      input.write("{}\n{}\n");
      await channel.closed;
      expect(calls).toBe(1);
    } finally {
      await channel.close();
    }
    const oversized = new PassThrough();
    const bounded = serveGithubChannel(
      oversized,
      async () => {},
      async () => {
        calls++;
        return Buffer.from("{}");
      },
    );
    try {
      oversized.write(Buffer.alloc(12 * 1024 ** 2 + 1, 65));
      await bounded.closed;
      expect(calls).toBe(1);
    } finally {
      await bounded.close();
    }
  });
  test("host large responses use bounded chunks and accept the next request before the prior ACK", async () => {
    const input = new PassThrough(),
      first = Promise.withResolvers<void>(),
      ack = Promise.withResolvers<void>(),
      second = Promise.withResolvers<void>();
    let calls = 0,
      frames = 0,
      bytes = 0;
    const response = Buffer.from(
      JSON.stringify({ pack: "A".repeat(8 * 1024 ** 2) }),
    );
    const channel = serveGithubChannel(
      input,
      async (chunk) => {
        expect(chunk.length).toBeLessThanOrEqual(65536);
        bytes += chunk.length;
        if (chunk[chunk.length - 1] !== 10) return;
        frames++;
        if (frames === 1) {
          input.write("{}\n");
          first.resolve();
          await ack.promise;
        } else second.resolve();
      },
      async () => {
        calls++;
        return response;
      },
    );
    try {
      input.write("{}\n");
      await first.promise;
      ack.resolve();
      await second.promise;
      expect(calls).toBe(2);
      expect(bytes).toBe(2 * (response.length + 1));
      input.end();
      await channel.closed;
    } finally {
      await channel.close();
    }
  });
  test("unsolicited/multiple response frames fail closed, never become a later reply", async () => {
    const input = new PassThrough(),
      output = new PassThrough(),
      pipe = createGithubPipeForwarder(input, output);
    try {
      const waiting = pipe.forward(
        Buffer.from('{"request":true}'),
        new AbortController().signal,
      );
      input.write("{}\n{}\n");
      await expect(waiting).rejects.toThrow();
      await expect(
        pipe.forward(Buffer.from("{}"), new AbortController().signal),
      ).rejects.toThrow();
    } finally {
      pipe.close();
    }
  });
});

describe("guest request-only gh client", () => {
  test("fixed loopback operation envelope; no host approval or credential channel", async () => {
    let received: unknown;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        expect(new URL(request.url).pathname).toBe("/github");
        received = await request.json();
        return Response.json({ stdout: "fixture", exitCode: 0 });
      },
    });
    try {
      expect(
        await requestGh(["repo", "view"], {
          port: server.port!,
          session: "fixture-session",
        }),
      ).toEqual({ stdout: "fixture", exitCode: 0 });
      expect(received).toEqual({
        session: "fixture-session",
        kind: "gh",
        argv: ["repo", "view"],
      });
      await expect(
        requestGh(["auth", "token"], {
          port: server.port!,
          session: "fixture-session",
        }),
      ).rejects.toThrow("Unsupported");
    } finally {
      server.stop(true);
    }
  });
});

describe("bounded signed Actions downloads", () => {
  test("one exact API-resolved log URL, storage gets no host Authorization", async () => {
    const calls: {
      url: string;
      headers: Headers;
      redirect: RequestRedirect | undefined;
    }[] = [];
    const forward = githubUpstream("fixture-not-real", async (url, init) => {
      calls.push({
        url: String(url),
        headers: new Headers(init.headers),
        redirect: init.redirect,
      });
      return calls.length === 1
        ? new Response(null, {
            status: 302,
            headers: {
              location:
                "https://fixture.blob.core.windows.net/logs/exact-run?sig=fixture",
            },
          })
        : new Response("scoped log");
    });
    const response = await forward({
      method: "GET",
      path: "/repos/owner/repo/actions/runs/1/logs",
      body: new Uint8Array(),
      signal: new AbortController().signal,
    });
    expect(await response.text()).toBe("scoped log");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers.get("authorization")).toBe(
      "Bearer fixture-not-real",
    );
    expect(calls[1]?.headers.has("authorization")).toBe(false);
    expect(calls.map((call) => call.redirect)).toEqual(["manual", "manual"]);
  });
  test("unsupported storage authority refuses instead of generic HTTPS fallback", async () => {
    let count = 0;
    const forward = githubUpstream("fixture-not-real", async () => {
      count++;
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/logs?sig=fixture" },
      });
    });
    await expect(
      forward({
        method: "GET",
        path: "/repos/owner/repo/actions/runs/1/logs",
        body: new Uint8Array(),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Unsupported scoped Actions log storage");
    expect(count).toBe(1);
  });
  test("stream byte limit cancels upstream deterministically", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBoundedBody(body, 9)).rejects.toThrow("byte limit");
    expect(cancelled).toBe(true);
  });
});

describe("GraphQL semantic scope guard", () => {
  test("private identity projection validates every repo and preserves originally requested fragment fields", () => {
    const guard = new OperationRoutes(
      parseGh(["repo", "view"]),
      "owner/repo",
      "alice",
      "REPO_1",
      "public",
    );
    const request = {
      method: "POST",
      path: "/graphql",
      body: Buffer.from(
        JSON.stringify({
          query: 'query {repository(owner:"owner",name:"repo"){name}}',
        }),
      ),
      signal: new AbortController().signal,
    };
    guard.validate(request);
    expect(JSON.parse(Buffer.from(request.body).toString()).query).toContain(
      "isPrivate",
    );
    const projected = guard.observe(
      request,
      Buffer.from(
        JSON.stringify({
          data: {
            repository: { id: "REPO_1", isPrivate: false, name: "repo" },
          },
        }),
      ),
    )!;
    expect(
      JSON.parse(Buffer.from(projected).toString()).data.repository,
    ).toEqual({ name: "repo" });
    const fragment = {
      ...request,
      body: Buffer.from(
        JSON.stringify({
          query:
            'fragment Repo on Repository{id name} query {repository(owner:"owner",name:"repo"){...Repo}}',
        }),
      ),
    };
    guard.validate(fragment);
    const originalId = guard.observe(
      fragment,
      Buffer.from(
        JSON.stringify({
          data: {
            repository: { id: "REPO_1", isPrivate: false, name: "repo" },
          },
        }),
      ),
    )!;
    expect(
      JSON.parse(Buffer.from(originalId).toString()).data.repository,
    ).toEqual({ id: "REPO_1", name: "repo" });
  });
  const request = (query: string, variables = {}) => ({
    method: "POST",
    path: "/graphql",
    body: Buffer.from(JSON.stringify({ query, variables })),
    signal: new AbortController().signal,
  });
  for (const query of [
    'query { repository(owner:"evil",name:"repo") { id } }',
    'mutation { deleteRepository(input:{repositoryId:"REPO_1"}) { clientMutationId } }',
    "query { viewer { repositories(first:10) { nodes { id } } } }",
    'query { node(id:"UNKNOWN") { id } }',
    'query { search(query:"repo:owner/repo OR repo:evil/private",type:ISSUE,first:10) { issueCount } }',
  ])
    test(`deny ${query}`, () => {
      const guard = new OperationRoutes(
        parseGh(["repo", "view"]),
        "owner/repo",
        "alice",
        "REPO_1",
        "public",
      );
      expect(() => guard.validate(request(query))).toThrow();
    });
});
