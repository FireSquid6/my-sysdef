export type Group =
  | "public_read"
  | "workspace_read"
  | "workspace_branch_push"
  | "issues"
  | "pull_requests"
  | "actions_view"
  | "workflow_definition_push"
  | "default_branch_update"
  | "other_private_read"
  | "other_repo_write";
export interface Operation {
  kind: string;
  write: boolean;
  group: Group;
  target?: string;
  repository?: string;
  fields: Record<string, string | boolean>;
}
interface Rule {
  flags?: Record<string, string>;
  switches?: string[];
  target?: boolean;
  write?: boolean;
  group: Group;
}
const rules: Record<string, Rule> = {
  "repo.view": { group: "workspace_read" },
  "issue.list": {
    group: "workspace_read",
    flags: {
      state: "state",
      limit: "limit",
      label: "label",
      assignee: "assignee",
    },
  },
  "issue.view": {
    group: "workspace_read",
    target: true,
    switches: ["comments"],
  },
  "issue.create": {
    group: "issues",
    write: true,
    flags: {
      title: "title",
      body: "body",
      label: "label",
      assignee: "assignee",
    },
  },
  "issue.edit": {
    group: "issues",
    write: true,
    target: true,
    flags: {
      title: "title",
      body: "body",
      "add-label": "add-label",
      "remove-label": "remove-label",
      "add-assignee": "add-assignee",
      "remove-assignee": "remove-assignee",
    },
  },
  "issue.comment": {
    group: "issues",
    write: true,
    target: true,
    flags: { body: "body" },
  },
  "issue.label": {
    group: "issues",
    write: true,
    target: true,
    flags: { add: "add-label", remove: "remove-label" },
  },
  "issue.assign": {
    group: "issues",
    write: true,
    target: true,
    flags: { add: "add-assignee", remove: "remove-assignee" },
  },
  "issue.close": {
    group: "issues",
    write: true,
    target: true,
    flags: { reason: "reason", comment: "comment" },
  },
  "issue.reopen": { group: "issues", write: true, target: true },
  "pr.list": {
    group: "workspace_read",
    flags: {
      state: "state",
      limit: "limit",
      base: "base",
      head: "head",
      author: "author",
    },
  },
  "pr.view": { group: "workspace_read", target: true, switches: ["comments"] },
  "pr.diff": { group: "workspace_read", target: true, switches: ["patch"] },
  "pr.checks": { group: "actions_view", target: true },
  "pr.create": {
    group: "pull_requests",
    write: true,
    flags: { title: "title", body: "body", base: "base", head: "head" },
    switches: ["draft"],
  },
  "pr.edit": {
    group: "pull_requests",
    write: true,
    target: true,
    flags: {
      title: "title",
      body: "body",
      base: "base",
      "add-label": "add-label",
      "remove-label": "remove-label",
      "add-reviewer": "add-reviewer",
      "remove-reviewer": "remove-reviewer",
    },
  },
  "pr.comment": {
    group: "pull_requests",
    write: true,
    target: true,
    flags: { body: "body" },
  },
  "pr.reviewer": {
    group: "pull_requests",
    write: true,
    target: true,
    flags: { add: "add-reviewer", remove: "remove-reviewer" },
  },
  "pr.ready": {
    group: "pull_requests",
    write: true,
    target: true,
    switches: ["undo"],
  },
  "pr.merge": {
    group: "default_branch_update",
    write: true,
    target: true,
    switches: ["squash", "merge", "rebase"],
  },
  "run.list": {
    group: "actions_view",
    flags: {
      limit: "limit",
      branch: "branch",
      status: "status",
      workflow: "workflow",
    },
  },
  "run.view": {
    group: "actions_view",
    target: true,
    switches: ["log", "log-failed"],
  },
  "run.log": { group: "actions_view", target: true },
  "run.watch": {
    group: "actions_view",
    target: true,
    switches: ["exit-status"],
  },
};
export function repository(value: string): string {
  if (
    typeof value !== "string" ||
    value.length > 140 ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value) ||
    value.endsWith(".git")
  )
    throw Error("Invalid canonical repository");
  return value.toLowerCase();
}
export function branch(value: string): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 240 ||
    /[\x00-\x20\x7f~^:?*\[\\]/.test(value) ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value === "@" ||
    value.includes("@{") ||
    value.includes("..") ||
    value.includes("//") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value
      .split("/")
      .some((part) => part.startsWith(".") || part.endsWith(".lock"))
  )
    throw Error("Invalid branch");
  return value;
}
export function oid(value: string): string {
  if (
    typeof value !== "string" ||
    !/^[a-f0-9]{40}$/.test(value) ||
    value === "0".repeat(40)
  )
    throw Error("Expected full SHA-1 commit");
  return value;
}
export function parseGh(argv: string[]): Operation {
  if (
    !Array.isArray(argv) ||
    argv.length > 48 ||
    argv.some(
      (value) =>
        typeof value !== "string" ||
        value.length > 65536 ||
        /[\0\x1b\r]/.test(value),
    ) ||
    argv.join("").length > 131072
  )
    throw Error("Invalid gh request");
  const [noun, verb, ...args] = argv;
  const kind = `${noun}.${verb}`;
  const rule = Object.hasOwn(rules, kind) ? rules[kind]! : undefined;
  if (!rule) throw Error("Unsupported gh operation");
  const fields: Operation["fields"] = {};
  let target: string | undefined;
  let explicitRepository: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const mapped =
        rule.flags && Object.hasOwn(rule.flags, name)
          ? rule.flags[name]!
          : undefined;
      if (Object.hasOwn(fields, mapped ?? name)) throw Error("Duplicate flag");
      if (mapped) {
        const value = args[++index];
        const literal = ["body", "title", "comment"].includes(mapped);
        if (
          value === undefined ||
          !value.length ||
          value === "-" ||
          (value.startsWith("-") && !literal)
        )
          throw Error("Flag needs literal value (stdin unsupported)");
        fields[mapped] = value;
      } else if (rule.switches?.includes(name)) fields[name] = true;
      else throw Error("Unsupported gh flag");
    } else if (
      kind === "repo.view" &&
      !explicitRepository &&
      !arg.startsWith("-")
    )
      explicitRepository = repository(arg);
    else if (rule.target && !target && /^[1-9][0-9]{0,15}$/.test(arg))
      target = arg;
    else
      throw Error(
        "Unsupported gh argument (URLs, repo overrides and branch selectors forbidden)",
      );
  }
  if (rule.target && !target) throw Error("Numeric target required");
  if (
    fields.limit &&
    (!/^[1-9][0-9]*$/.test(String(fields.limit)) || Number(fields.limit) > 100)
  )
    throw Error("Limit must be 1..100");
  if (
    fields.state &&
    !["open", "closed", "merged", "all"].includes(String(fields.state))
  )
    throw Error("Invalid state");
  if (kind.endsWith(".create") && (!fields.title || !fields.body))
    throw Error("Create requires title and literal body");
  if (kind.endsWith(".comment") && !fields.body)
    throw Error("Comment requires literal body");
  if (
    [
      "issue.edit",
      "issue.label",
      "issue.assign",
      "pr.edit",
      "pr.reviewer",
    ].includes(kind) &&
    !Object.keys(fields).length
  )
    throw Error("Empty edit");
  if (kind === "pr.create") {
    if (!fields.head || !fields.base)
      throw Error("PR creation needs explicit same-repository head/base");
    branch(String(fields.head));
    branch(String(fields.base));
  }
  if (fields.base) branch(String(fields.base));
  if (kind === "pr.list") {
    if (fields.head) branch(String(fields.head));
    if (
      [fields.head, fields.base].some(
        (value) =>
          value !== undefined &&
          /[\p{White_Space}\p{Cc}\p{Cf}]/u.test(String(value)),
      )
    )
      throw Error("Unsafe branch search selector");
    if (
      fields.author &&
      !/^(?:@me|[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?)$/.test(
        String(fields.author),
      )
    )
      throw Error("Literal GitHub author login required");
  }
  if (
    fields.workflow &&
    (/[\x00-\x1f\x7f%\\]/.test(String(fields.workflow)) ||
      String(fields.workflow).includes(".."))
  )
    throw Error("Invalid workflow selector");
  if (kind === "pr.merge" && Object.keys(fields).length !== 1)
    throw Error("Choose exactly one merge method");
  return {
    kind,
    write: Boolean(rule.write),
    group: rule.group,
    target,
    ...(explicitRepository ? { repository: explicitRepository } : {}),
    fields,
  };
}
// Only broker-created operations reach this compiler; reparse before execution.
export function ghArgv(op: Operation, repo: string, head?: string): string[] {
  const aliases: Record<string, string> = {
    "issue.label": "issue.edit",
    "issue.assign": "issue.edit",
    "pr.reviewer": "pr.edit",
    "run.log": "run.view",
  };
  const args = (aliases[op.kind] ?? op.kind).split(".");
  if (op.target) args.push(op.target);
  if (op.kind === "repo.view") args.push(repository(repo));
  else args.push("--repo", repository(repo));
  for (const [name, value] of Object.entries(op.fields)) {
    args.push(`--${name}`);
    if (value !== true) args.push(String(value));
  }
  if (op.kind === "run.log") args.push("--log");
  if (op.kind === "pr.merge") args.push("--match-head-commit", oid(head!));
  return args;
}
