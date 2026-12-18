import {
  branch,
  ghArgv,
  oid,
  parseGh,
  repository,
  type Group,
  type Operation,
} from "./parser";
import { repositoryId } from "./identity";
export type Duration = "once" | "session" | "directory";
export type DirectoryCapability =
  | "read"
  | "workspace_branch_push"
  | "issues"
  | "pull_requests"
  | "actions_view";
export function directoryCapability(group: Group): DirectoryCapability | null {
  if (["workspace_read", "public_read", "other_private_read"].includes(group))
    return "read";
  if (
    [
      "workspace_branch_push",
      "issues",
      "pull_requests",
      "actions_view",
    ].includes(group)
  )
    return group as DirectoryCapability;
  return null;
}
export interface ApprovalRequest {
  session: string;
  account: string;
  repository: string;
  group: Group;
  exact: string;
  capability: DirectoryCapability | null;
  durations: readonly Duration[];
  reason: string;
}
// Host-only capability. No implementation or persistence may come from sandbox input.
export interface ApprovalAuthority {
  authorize(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean>;
  list(session: string): Promise<unknown>;
  revoke(session: string, id: string): Promise<void>;
}
export interface PullRequestIdentity {
  number: string;
  head: string;
  base: string;
  headRepository: string;
  baseRepository: string;
  workflowChanged?: boolean;
}
export interface Metadata {
  repository: string;
  repositoryId: string;
  account: string;
  visibility: "public" | "private";
  defaultBranch: string;
  defaultTip: string;
  pr?: PullRequestIdentity;
}
export interface Policy {
  enabled: boolean;
  groups: Partial<Record<Group, "allow" | "ask" | "deny">>;
  extraProtectedBranches: readonly string[];
}
export interface HostTransport {
  // Fresh authenticated host lookup, canonical repo ID/active account, no redirects.
  metadata(
    repo: string,
    pr?: string,
    inspectWorkflow?: boolean,
    signal?: AbortSignal,
  ): Promise<Metadata>;
  // Fixed host binary/private cwd/sanitized env/no stdin; timeout and capped output.
  // Must report nonzero gh status, including approved-but-GitHub-denied, as failure.
  execute(
    argv: readonly string[],
    expected: Metadata,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; exitCode: number }>;
}
export function snapshotPolicy(policy: Policy): Policy {
  const groups: readonly string[] = [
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
  ];
  if (
    !policy ||
    typeof policy.enabled !== "boolean" ||
    !policy.groups ||
    !Array.isArray(policy.extraProtectedBranches)
  )
    throw Error("Invalid GitHub policy");
  for (const [group, value] of Object.entries(policy.groups))
    if (
      !groups.includes(group) ||
      !["allow", "ask", "deny"].includes(String(value))
    )
      throw Error("Unknown GitHub policy group/decision");
  if (policy.groups.default_branch_update === "allow")
    throw Error("Default branch cannot persistently allow updates");
  for (const name of policy.extraProtectedBranches) branch(name);
  return structuredClone(policy);
}
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);
export class GithubBroker {
  private busy = false;
  private readonly workspace: string;
  private readonly policy: Policy;
  private readonly repositoryIds = new Map<string, string>();
  constructor(
    private readonly session: string,
    workspace: string,
    private readonly account: string,
    policy: Policy,
    private readonly host: HostTransport,
    private readonly approvals: ApprovalAuthority,
    workspaceRepositoryId: string,
    pinnedRepositories: Readonly<Record<string, string>> = {},
  ) {
    this.workspace = repository(workspace);
    this.repositoryIds.set(this.workspace, repositoryId(workspaceRepositoryId));
    if (Object.keys(pinnedRepositories).length > 128)
      throw Error("Repository identity capacity limit");
    for (const [name, id] of Object.entries(pinnedRepositories)) {
      const canonical = repository(name),
        stable = repositoryId(id);
      if (canonical === this.workspace && stable !== workspaceRepositoryId)
        throw Error("Conflicting workspace repository ID");
      this.repositoryIds.set(canonical, stable);
    }
    if (this.repositoryIds.size > 128)
      throw Error("Repository identity capacity limit");
    this.policy = snapshotPolicy(policy);
    if (!session || !account) throw Error("Missing launch identity");
  }
  private async identity(
    repo: string,
    operation: Operation,
    signal?: AbortSignal,
  ): Promise<Metadata> {
    const info = await this.host.metadata(
      repo,
      operation.kind.startsWith("pr.") ? operation.target : undefined,
      operation.kind === "pr.merge",
      signal,
    );
    if (
      repository(info.repository) !== repo ||
      info.account !== this.account ||
      !["public", "private"].includes(info.visibility)
    )
      throw Error("Repository/account identity changed or unverifiable");
    const stableId = repositoryId(info.repositoryId);
    const pinned = this.repositoryIds.get(repo);
    if (pinned && stableId !== pinned)
      throw Error("Immutable repository identity changed");
    if (!pinned) {
      if (this.repositoryIds.size >= 128)
        throw Error("Repository identity capacity limit");
      this.repositoryIds.set(repo, stableId);
    }
    if (operation.kind.startsWith("pr.") && operation.target) {
      const pr = info.pr;
      if (
        !pr ||
        pr.number !== operation.target ||
        repository(pr.headRepository) !== repo ||
        repository(pr.baseRepository) !== repo
      )
        throw Error("Cross-repository PR ambiguous/unsupported");
      oid(pr.head);
      oid(pr.base);
    }
    return info;
  }
  async run(
    argv: string[],
    requestedRepository?: string,
    reason = "",
    signal?: AbortSignal,
  ): Promise<{ stdout: string; exitCode: number }> {
    signal?.throwIfAborted();
    if (this.busy) throw Error("GitHub job limit (1)");
    this.busy = true;
    try {
      if (!this.policy.enabled) throw Error("GitHub disabled");
      const operation = parseGh(argv);
      if (
        operation.repository &&
        requestedRepository &&
        operation.repository !== repository(requestedRepository)
      )
        throw Error("Conflicting repository identity");
      const repo = repository(
        operation.repository ?? requestedRepository ?? this.workspace,
      );
      const before = await this.identity(repo, operation, signal);
      signal?.throwIfAborted();
      let group: Group = operation.group;
      if (repo !== this.workspace)
        group = operation.write
          ? "other_repo_write"
          : before.visibility === "public"
            ? "public_read"
            : "other_private_read";
      if (
        operation.write &&
        (this.policy.groups[operation.group] === "deny" ||
          (repo !== this.workspace &&
            this.policy.groups.other_repo_write === "deny"))
      )
        throw Error("GitHub policy denied");
      const merge = operation.kind === "pr.merge";
      if (merge) group = "default_branch_update";
      let decision = this.policy.groups[group] ?? "ask";
      // Cross-repository mutations and private reads never inherit workspace allows.
      if (
        repo !== this.workspace &&
        (operation.write || before.visibility !== "public") &&
        decision === "allow"
      )
        decision = "ask";
      if (merge && decision === "allow") decision = "ask";
      if (decision === "deny") throw Error("GitHub policy denied");
      if (merge) {
        branch(before.defaultBranch);
        oid(before.defaultTip);
        if (!before.pr || typeof before.pr.workflowChanged !== "boolean")
          throw Error("Unknown live PR/workflow identity");
        if (
          before.pr.workflowChanged &&
          this.policy.groups.workflow_definition_push === "deny"
        )
          throw Error("Workflow merge denied");
      }
      const exact = JSON.stringify({
        repo,
        repositoryId: before.repositoryId,
        visibility: before.visibility,
        operation,
        ...(merge
          ? {
              defaultBranch: before.defaultBranch,
              defaultTip: before.defaultTip,
              pr: before.pr,
            }
          : {}),
      });
      if (decision === "ask" && exact.length > 8192)
        throw Error("Approval payload exceeds 8 KiB; reduce literal content");
      if (
        decision === "ask" &&
        !(await this.approvals.authorize(
          {
            session: this.session,
            account: this.account,
            repository: repo,
            group,
            exact,
            capability: directoryCapability(operation.group),
            durations: merge
              ? ["once"]
              : directoryCapability(operation.group)
                ? ["once", "session", "directory"]
                : ["once", "session"],
            reason: reason.slice(0, 512),
          },
          signal,
        ))
      )
        throw Error("GitHub approval denied");
      if (
        merge &&
        before.pr!.workflowChanged &&
        !(await this.approvals.authorize(
          {
            session: this.session,
            account: this.account,
            repository: repo,
            group: "workflow_definition_push",
            exact,
            capability: null,
            durations: ["once", "session"],
            reason: reason.slice(0, 512),
          },
          signal,
        ))
      )
        throw Error("Workflow merge approval denied");
      signal?.throwIfAborted();
      const after = await this.identity(repo, operation, signal);
      signal?.throwIfAborted();
      if (!same(before, after))
        throw Error("GitHub identity changed; request new approval");
      const result = await this.host.execute(
        ghArgv(operation, repo, merge ? before.pr!.head : undefined),
        after,
        signal,
      );
      if (result.stdout.length > 4 * 1024 * 1024)
        throw Error("GitHub output limit");
      if (result.exitCode !== 0)
        throw Error(
          "GitHub denied or operation failed; no privilege escalation",
        );
      return result;
    } finally {
      this.busy = false;
    }
  }
  listApprovals() {
    return this.approvals.list(this.session);
  }
  revokeApproval(id: string) {
    return this.approvals.revoke(this.session, id);
  }
}
