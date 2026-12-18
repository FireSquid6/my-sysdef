import path from "node:path";
import fs from "node:fs";
import type { Policy } from "../policy";
import {
  createCapabilityAuthority,
  type DirectoryGrant,
} from "../approvals/capabilities";
import { tomlPersistence } from "../approvals/persistence";
import { createBoundedGithubService } from "../github/service";
import type { Policy as GithubPolicy } from "../github/broker";
import type { WorkerTools } from "../github/worker-protocol";

export function validateGithubNativeSelection(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): void {
  for (const name of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
  ])
    if (Object.hasOwn(env, name))
      throw Error(
        `GitHub: outside ${name} selection is unsupported; no stored-account fallback`,
      );
  for (const [name, expected] of [
    ["HOME", home],
    ["GH_HOST", "github.com"],
    ["GH_CONFIG_DIR", path.join(home, ".config/gh")],
    ["XDG_CONFIG_HOME", path.join(home, ".config")],
  ])
    if (env[name] !== undefined && env[name] !== expected)
      throw Error(
        `GitHub: outside ${name} differs from the supported native account source; no fallback`,
      );
}
function keyringBus(uid: number): string {
  const runtime = `/run/user/${uid}`,
    socket = path.join(runtime, "bus");
  const parent = fs.lstatSync(runtime),
    bus = fs.lstatSync(socket);
  if (
    !parent.isDirectory() ||
    parent.uid !== uid ||
    (parent.mode & 0o777) !== 0o700 ||
    fs.realpathSync(runtime) !== runtime ||
    !bus.isSocket() ||
    bus.uid !== uid ||
    fs.realpathSync(socket) !== socket
  )
    throw Error(
      "GitHub: canonical private account session bus required for native credential reuse; no file-token fallback",
    );
  return socket;
}

const groups = [
  "public_read",
  "workspace_read",
  "workspace_branch_push",
  "issues",
  "pull_requests",
  "actions_view",
  "workflow_definition_push",
  "default_branch_update",
  "other_private_read",
  "other_repo_write",
] as const;
export function githubLaunchPolicy(policy: Policy): {
  repository: string;
  policy: GithubPolicy;
} {
  if (
    policy.github.enabled !== true ||
    typeof policy.github.repository !== "string"
  )
    throw Error(
      "GitHub: enable and configure an exact repository in trusted account policy; workspace Git configuration is not an authority",
    );
  const permissions = Object.fromEntries(
    groups.map((group) => {
      const value = policy.github[group];
      if (value !== "allow" && value !== "ask" && value !== "deny")
        throw Error("GitHub: invalid trusted operation policy");
      return [group, value];
    }),
  ) as GithubPolicy["groups"];
  return {
    repository: policy.github.repository,
    policy: {
      enabled: true,
      groups: permissions,
      extraProtectedBranches: [
        ...((policy.github.extra_protected_branches ?? []) as string[]),
      ],
    },
  };
}

/** Host-only composition; the service performs its own bounded preflight before exposing identity. */
export async function startGithubHost(
  options: {
    policy: Policy;
    session: string;
    home: string;
    tools: WorkerTools;
    tls: { key: string; cert: string; ca: string };
    signal: AbortSignal;
    uid: number;
    outsideEnv: Readonly<Record<string, string | undefined>>;
  },
  construct: typeof createBoundedGithubService = createBoundedGithubService,
) {
  validateGithubNativeSelection(options.home, options.outsideEnv);
  const selected = githubLaunchPolicy(options.policy);
  let capabilities: ReturnType<typeof createCapabilityAuthority> | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  const service = await construct({
    tools: options.tools,
    signal: options.signal,
    launch: {
      session: options.session,
      workspace: selected.repository,
      policy: selected.policy,
      ghConfigDirectory: path.join(options.home, ".config/gh"),
      keyringSocket: keyringBus(options.uid),
      tls: options.tls,
    },
    authority(identity) {
      capabilities = createCapabilityAuthority({
        session: options.session,
        account: identity.account,
        client: options.policy.client,
        project: options.policy.project,
        root: options.policy.cwd,
        now: () => performance.now(),
        directoryGrants: options.policy.github
          .directory_grants as DirectoryGrant[],
        persistence: tomlPersistence({
          python: options.tools.python,
          home: options.home,
          configPath: options.policy.config,
          root: options.policy.cwd,
          project: options.policy.project,
        }),
      });
      tick = setInterval(() => capabilities!.host.tick(), 1000);
      tick.unref();
      return capabilities.authority;
    },
  });
  if (!capabilities) {
    await service.close();
    throw Error("GitHub: bounded preflight did not bind the shared authority");
  }
  let closing: Promise<void> | undefined;
  return {
    identity: service.identity,
    capabilities,
    handleJson: (bytes: Uint8Array, signal?: AbortSignal) =>
      service.handleJson(bytes, signal),
    close() {
      return (closing ??= (async () => {
        try {
          await service.close();
        } finally {
          if (tick) clearInterval(tick);
          capabilities!.host.close();
        }
      })());
    },
  };
}
