import { branch, oid, parseGh, repository, type Group } from "./parser";
import { directoryCapability, type ApprovalRequest } from "./broker";
import { repositoryId } from "./identity";
import type {
  WorkerIdentity,
  WorkerJob,
  WorkerLaunch,
} from "./worker-protocol";
function fields(
  value: unknown,
  names: readonly string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== [...names].sort().join(",")
  )
    throw Error("Unexpected approval fields");
  return value as Record<string, unknown>;
}
const same = (first: unknown, second: unknown) =>
  JSON.stringify(first) === JSON.stringify(second);
// The worker can request approval, never manufacture a different operation/capability or a decision.
export function validateWorkerApproval(
  request: ApprovalRequest,
  job: WorkerJob,
  launch: WorkerLaunch,
  identity: WorkerIdentity,
  pins: ReadonlyMap<string, string>,
): void {
  fields(request, [
    "session",
    "account",
    "repository",
    "group",
    "exact",
    "capability",
    "durations",
    "reason",
  ]);
  if (
    request.session !== launch.session ||
    request.account !== identity.account ||
    typeof request.exact !== "string" ||
    request.exact.length > 8192
  )
    throw Error("Wrong approval session/account/size");
  const repo = repository(request.repository);
  const exact = JSON.parse(request.exact) as Record<string, unknown>;
  let group: Group,
    capability: ReturnType<typeof directoryCapability>,
    reason: string;
  if (job.kind === "gh") {
    const operation = parseGh(job.argv);
    const target = repository(
      operation.repository ?? job.repository ?? launch.workspace,
    );
    const merge = operation.kind === "pr.merge";
    fields(
      exact,
      merge
        ? [
            "repo",
            "repositoryId",
            "visibility",
            "operation",
            "defaultBranch",
            "defaultTip",
            "pr",
          ]
        : ["repo", "repositoryId", "visibility", "operation"],
    );
    if (
      repo !== target ||
      exact.repo !== target ||
      repositoryId(exact.repositoryId) !== pins.get(repo) ||
      !same(exact.operation, operation) ||
      !["public", "private"].includes(String(exact.visibility))
    )
      throw Error("Approval differs from requested gh operation");
    group =
      repo === identity.repository
        ? operation.group
        : operation.write
          ? "other_repo_write"
          : exact.visibility === "public"
            ? "public_read"
            : "other_private_read";
    capability = directoryCapability(operation.group);
    reason = job.reason ?? "";
    if (
      operation.write &&
      (launch.policy.groups[operation.group] === "deny" ||
        (repo !== identity.repository &&
          launch.policy.groups.other_repo_write === "deny"))
    )
      throw Error("Denied operation cannot request escalation");
    if (merge) {
      branch(exact.defaultBranch as string);
      oid(exact.defaultTip as string);
      const pr = fields(exact.pr, [
        "number",
        "head",
        "base",
        "headRepository",
        "baseRepository",
        "workflowChanged",
      ]);
      if (
        pr.number !== operation.target ||
        repository(pr.headRepository as string) !== repo ||
        repository(pr.baseRepository as string) !== repo ||
        typeof pr.workflowChanged !== "boolean"
      )
        throw Error("PR approval identity mismatch");
      oid(pr.head as string);
      oid(pr.base as string);
      group =
        request.group === "workflow_definition_push" && pr.workflowChanged
          ? "workflow_definition_push"
          : "default_branch_update";
      capability = null;
      if (launch.policy.groups.default_branch_update === "deny")
        throw Error("Denied merge cannot escalate");
    }
  } else if (job.kind === "git-push") {
    fields(exact, [
      "repository",
      "repositoryId",
      "branch",
      "prior",
      "commit",
      "defaultBranch",
      "defaultTip",
    ]);
    if (
      repo !== identity.repository ||
      exact.repository !== repo ||
      exact.repositoryId !== identity.repositoryId ||
      exact.branch !== job.branch ||
      exact.prior !== job.old ||
      exact.commit !== job.commit
    )
      throw Error("Approval differs from requested exact Git update");
    branch(exact.defaultBranch as string);
    oid(exact.defaultTip as string);
    const protectedBranch =
      job.branch === exact.defaultBranch ||
      launch.policy.extraProtectedBranches.includes(job.branch);
    const primary: Group = protectedBranch
      ? "default_branch_update"
      : "workspace_branch_push";
    if (launch.policy.groups[primary] === "deny")
      throw Error("Denied push cannot escalate");
    group =
      request.group === "workflow_definition_push"
        ? "workflow_definition_push"
        : primary;
    capability =
      group === "workflow_definition_push" || protectedBranch
        ? null
        : "workspace_branch_push";
    reason = job.reason ?? "";
  } else {
    if (job.kind === "identity") throw Error("Unexpected approval");
    const expected =
      job.kind === "git-refs"
        ? { refs: identity.repository, repositoryId: identity.repositoryId }
        : job.kind === "git-fetch"
          ? { fetch: job.branch, repositoryId: identity.repositoryId }
          : {
              view: {
                branch: job.branch,
                commit: job.commit,
                ...(job.base ? { base: job.base } : {}),
              },
              repositoryId: identity.repositoryId,
            };
    if (repo !== identity.repository || !same(exact, expected))
      throw Error("Approval differs from requested Git read/view");
    group = "workspace_read";
    capability = "read";
    reason =
      job.kind === "git-refs" ? "Scoped branch metadata" : "Scoped fetch";
  }
  const durations =
    group === "default_branch_update"
      ? ["once"]
      : capability
        ? ["once", "session", "directory"]
        : ["once", "session"];
  if (
    request.group !== group ||
    request.capability !== capability ||
    request.reason !== reason ||
    !same(request.durations, durations) ||
    launch.policy.groups[group] === "deny"
  )
    throw Error("Approval capability/duration differs from request or policy");
}
