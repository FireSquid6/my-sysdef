import {
  parse,
  Kind,
  print,
  visit,
  valueFromASTUntyped,
  type FieldNode,
  type DocumentNode,
  type SelectionSetNode,
  type FragmentDefinitionNode,
} from "graphql";
import { repository, type Operation } from "./parser";
import { httpLimits, type ScopedHttpRequest } from "./tls";
import { repositoryId } from "./identity";

const mutations: Record<string, readonly string[]> = {
  "issue.create": [
    "createIssue",
    "replaceActorsForAssignable",
    "addAssigneesToAssignable",
  ],
  "issue.edit": [
    "updateIssue",
    "addLabelsToLabelable",
    "removeLabelsFromLabelable",
    "replaceActorsForAssignable",
    "addAssigneesToAssignable",
    "removeAssigneesFromAssignable",
  ],
  "issue.label": ["addLabelsToLabelable", "removeLabelsFromLabelable"],
  "issue.assign": [
    "replaceActorsForAssignable",
    "addAssigneesToAssignable",
    "removeAssigneesFromAssignable",
  ],
  "issue.close": ["closeIssue", "addComment"],
  "issue.reopen": ["reopenIssue"],
  "issue.comment": ["addComment"],
  "pr.create": ["createPullRequest"],
  "pr.edit": [
    "updatePullRequest",
    "addLabelsToLabelable",
    "removeLabelsFromLabelable",
    "requestReviews",
    "requestReviewsByLogin",
  ],
  "pr.reviewer": ["requestReviews", "requestReviewsByLogin"],
  "pr.ready": ["markPullRequestReadyForReview", "convertPullRequestToDraft"],
  "pr.comment": ["addComment"],
  "pr.merge": ["mergePullRequest"],
};
const forbiddenTraversal = new Set([
  "repositories",
  "forks",
  "parent",
  "organizations",
  "membersWithRole",
  "sponsors",
  "starredRepositories",
  "repositoryDiscussions",
]);
const maxNodes = 3000;
function selectionFields(
  set: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  depth = 0,
  budget = { nodes: 0 },
): FieldNode[] {
  if (depth > 20 || ++budget.nodes > maxNodes)
    throw Error("GraphQL fragment complexity limit");
  return set.selections.flatMap((node) => {
    if (++budget.nodes > maxNodes)
      throw Error("GraphQL fragment complexity limit");
    if (node.kind === "Field") return [node];
    if (node.kind === "InlineFragment")
      return selectionFields(node.selectionSet, fragments, depth + 1, budget);
    const fragment = fragments.get(node.name.value);
    if (!fragment) throw Error("Unknown GraphQL fragment");
    return selectionFields(fragment.selectionSet, fragments, depth + 1, budget);
  });
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid GitHub object");
  return value as Record<string, unknown>;
}
// One instance per compiled gh job: discovered opaque IDs can never leak between approvals.
export class OperationRoutes {
  expectedHead: string | undefined;
  private readonly repo: string;
  private readonly scopedIds = new Set<string>();
  private readonly subjectIds = new Set<string>();
  private readonly repoIds = new Set<string>();
  private readonly workflowIds = new Set<string>();
  private readonly jobIds = new Set<string>();
  private readonly rootRepositories = new WeakMap<
    ScopedHttpRequest,
    string[]
  >();
  private readonly replies = new WeakMap<
    ScopedHttpRequest,
    { document: DocumentNode; added: WeakMap<FieldNode, string[]> }
  >();
  constructor(
    private readonly operation: Operation,
    repo: string,
    private readonly account: string,
    private readonly expectedRepositoryId: string,
    private readonly expectedVisibility: "public" | "private",
  ) {
    repositoryId(expectedRepositoryId);
    this.repo = repository(repo);
  }
  private rememberSubject(value: unknown) {
    if (!value) return;
    const subject = object(value);
    if (typeof subject.id === "string") this.subjectIds.add(subject.id);
  }
  private projectReply(request: ScopedHttpRequest, data: unknown): boolean {
    const metadata = this.replies.get(request);
    if (!metadata) return false;
    const fragments = new Map(
      metadata.document.definitions
        .filter((def) => def.kind === "FragmentDefinition")
        .map((def) => [def.name.value, def]),
    );
    let visited = 0,
      stripped = false;
    const selections = (set: SelectionSetNode) =>
      selectionFields(set, fragments);
    const walk = (set: SelectionSetNode, value: unknown, depth = 0) => {
      if (value === null || value === undefined) return;
      if (++visited > 100000 || depth > 24)
        throw Error("Reply complexity limit");
      if (Array.isArray(value)) {
        for (const item of value) walk(set, item, depth + 1);
        return;
      }
      const record = object(value);
      for (const field of selections(set)) {
        const child = record[field.alias?.value ?? field.name.value];
        if (
          child !== null &&
          child !== undefined &&
          ["repository", "headRepository", "baseRepository"].includes(
            field.name.value,
          )
        ) {
          const repo = object(child);
          if (
            repositoryId(repo.id) !== this.expectedRepositoryId ||
            typeof repo.isPrivate !== "boolean" ||
            (repo.isPrivate ? "private" : "public") !== this.expectedVisibility
          )
            throw Error(
              "Immutable repository ID/visibility changed in GraphQL response",
            );
          this.repoIds.add(this.expectedRepositoryId);
          for (const name of metadata.added.get(field) ?? []) {
            delete repo[name];
            stripped = true;
          }
        }
        if (field.selectionSet) walk(field.selectionSet, child, depth + 1);
      }
    };
    const operation = metadata.document.definitions.find(
      (def) => def.kind === "OperationDefinition",
    )!;
    walk(operation.selectionSet, data);
    return stripped;
  }
  observe(request: ScopedHttpRequest, bytes: Uint8Array): Uint8Array | void {
    let body: Record<string, unknown>;
    try {
      body = object(JSON.parse(Buffer.from(bytes).toString("utf8")));
    } catch {
      return;
    }
    const projected =
      request.path === "/graphql" && body.data
        ? this.projectReply(request, body.data)
        : false;
    const collect = (value: unknown, depth = 0) => {
      if (!value || typeof value !== "object" || depth > 24) return;
      if (Array.isArray(value)) {
        for (const item of value) collect(item, depth + 1);
        return;
      }
      const entry = value as Record<string, unknown>;
      if (typeof entry.id === "string") this.scopedIds.add(entry.id);
      for (const nested of Object.values(entry)) collect(nested, depth + 1);
    };
    if (request.path === "/graphql" && body.data) {
      const data = object(body.data);
      for (const alias of this.rootRepositories.get(request) ?? []) {
        const target = data[alias];
        if (!target) continue;
        const id = object(target).id;
        if (id !== undefined && repositoryId(id) !== this.expectedRepositoryId)
          throw Error(
            "Immutable repository identity changed in GraphQL response",
          );
        if (id !== undefined) this.repoIds.add(repositoryId(id));
      }
      if (data.repository) {
        const repo = object(data.repository);
        if (typeof repo.id === "string") {
          if (repositoryId(repo.id) !== this.expectedRepositoryId)
            throw Error(
              "Immutable repository identity changed in GraphQL response",
            );
          this.repoIds.add(repo.id);
        }
        for (const name of ["issue", "pullRequest", "issueOrPullRequest"])
          this.rememberSubject(repo[name]);
      }
      for (const name of ["createIssue", "createPullRequest"]) {
        const mutation = data[name];
        if (!mutation) continue;
        const result = object(mutation);
        this.rememberSubject(result.issue);
        this.rememberSubject(result.pullRequest);
      }
      collect(data);
    }
    if (request.path.startsWith(`/repos/${this.repo}/actions/`)) {
      if (body.workflow_id) this.workflowIds.add(String(body.workflow_id));
      if (Array.isArray(body.jobs))
        for (const job of body.jobs) {
          const row = object(job);
          if (row.id) this.jobIds.add(String(row.id));
        }
      if (Array.isArray(body.workflow_runs))
        for (const run of body.workflow_runs) {
          const row = object(run);
          if (row.workflow_id) this.workflowIds.add(String(row.workflow_id));
        }
      if (Array.isArray(body.workflows))
        for (const flow of body.workflows) {
          const row = object(flow);
          if (row.id) this.workflowIds.add(String(row.id));
        }
    }
    if (projected) return Buffer.from(JSON.stringify(body));
  }
  validate(request: ScopedHttpRequest) {
    if (request.path === "/graphql" && request.method === "POST")
      return this.graphql(request);
    if (
      request.method !== "GET" ||
      request.body.length ||
      !request.path.startsWith(`/repos/${this.repo}/`)
    )
      throw Error("GitHub route denied");
    const url = new URL(request.path, "https://api.github.com");
    if (url.origin !== "https://api.github.com" || /\.\.|\\/.test(url.pathname))
      throw Error("GitHub path denied");
    for (const [key, value] of url.searchParams) {
      if (
        ![
          "per_page",
          "page",
          "branch",
          "status",
          "event",
          "actor",
          "head_sha",
          "exclude_pull_requests",
          "check_suite_id",
          "filter",
        ].includes(key) ||
        value.length > 256
      )
        throw Error("GitHub query denied");
      if (
        ["per_page", "page"].includes(key) &&
        (!/^[1-9][0-9]*$/.test(value) || Number(value) > 100)
      )
        throw Error("GitHub pagination denied");
    }
    const suffix = url.pathname.slice(`/repos/${this.repo}/`.length);
    const op = this.operation;
    if (op.kind === "repo.view" && suffix === "readme") return;
    if (op.kind === "pr.diff" && suffix === `pulls/${op.target}`) return;
    if (
      op.kind === "pr.checks" &&
      /^commits\/[a-f0-9]{40}\/(check-runs|status)$/.test(suffix)
    )
      return;
    if (!op.kind.startsWith("run."))
      throw Error("Unsupported scoped REST route");
    if (
      op.kind === "run.list" &&
      ["actions/runs", "actions/workflows"].includes(suffix)
    )
      return;
    if (
      op.target &&
      [
        `actions/runs/${op.target}`,
        `actions/runs/${op.target}/jobs`,
        `actions/runs/${op.target}/artifacts`,
      ].includes(suffix)
    )
      return;
    if (
      (op.kind === "run.log" || op.fields.log || op.fields["log-failed"]) &&
      (suffix === `actions/runs/${op.target}/logs` ||
        [...this.jobIds].some((id) => suffix === `actions/jobs/${id}/logs`))
    )
      return;
    if (
      [...this.jobIds].some((id) => suffix === `check-runs/${id}/annotations`)
    )
      return;
    if (
      [...this.workflowIds].some(
        (id) =>
          suffix === `actions/workflows/${id}` ||
          (op.kind === "run.list" && suffix === `actions/workflows/${id}/runs`),
      )
    )
      return;
    if (
      op.kind === "run.list" &&
      typeof op.fields.workflow === "string" &&
      suffix === `actions/workflows/${encodeURIComponent(op.fields.workflow)}`
    )
      return;
    throw Error("Unsupported scoped Actions route");
  }
  private graphql(request: ScopedHttpRequest) {
    const payload = object(
      JSON.parse(Buffer.from(request.body).toString("utf8")),
    );
    if (typeof payload.query !== "string" || payload.query.length > 65536)
      throw Error("Invalid GraphQL document");
    let document = parse(payload.query, { maxTokens: 10000 });
    // Explicit same-repository --head/--base never needs gh's fork-network discovery.
    if (this.operation.kind === "pr.create") {
      document = visit(document, {
        Field(node) {
          if (["parent", "forks"].includes(node.name.value)) return null;
        },
      });
    }
    const originalFragments = new Map(
      document.definitions
        .filter((def) => def.kind === "FragmentDefinition")
        .map((def) => [def.name.value, def]),
    );
    const added = new WeakMap<FieldNode, string[]>();
    document = visit(document, {
      Field: {
        leave(node) {
          if (
            !node.selectionSet ||
            !["repository", "headRepository", "baseRepository"].includes(
              node.name.value,
            )
          )
            return;
          const names: string[] = [];
          for (const name of ["id", "isPrivate"]) {
            const field = selectionFields(
              node.selectionSet,
              originalFragments,
            ).find((item) => (item.alias?.value ?? item.name.value) === name);
            if (field && field.name.value !== name)
              throw Error("Repository metadata alias denied");
            if (!field) names.push(name);
          }
          if (!names.length) return;
          const result: FieldNode = {
            ...node,
            selectionSet: {
              ...node.selectionSet,
              selections: [
                ...node.selectionSet.selections,
                ...names.map((name) => ({
                  kind: Kind.FIELD as const,
                  name: { kind: Kind.NAME as const, value: name },
                })),
              ],
            },
          };
          added.set(result, names);
          return result;
        },
      },
    });
    const definitions = document.definitions.filter(
      (def) => def.kind === "OperationDefinition",
    );
    if (definitions.length !== 1)
      throw Error("Exactly one GraphQL operation required");
    const definition = definitions[0]!;
    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const def of document.definitions)
      if (def.kind === "FragmentDefinition") fragments.set(def.name.value, def);
    const variables = payload.variables ? object(payload.variables) : {};
    let nodes = 0;
    const fields = (selection: SelectionSetNode): FieldNode[] => {
      if (++nodes > maxNodes) throw Error("GraphQL complexity limit");
      return selectionFields(selection, fragments);
    };
    const args = (field: FieldNode) =>
      Object.fromEntries(
        (field.arguments ?? []).map((arg) => [
          arg.name.value,
          valueFromASTUntyped(arg.value, variables),
        ]),
      );
    const walk = (field: FieldNode, depth = 0) => {
      if (++nodes > maxNodes || depth > 24 || field.directives?.length)
        throw Error("GraphQL complexity/directive denied");
      const name = field.name.value,
        values = args(field);
      if (forbiddenTraversal.has(name))
        throw Error("GraphQL cross-repository traversal denied");
      if (
        ["issue", "pullRequest", "issueOrPullRequest"].includes(name) &&
        this.operation.target &&
        values.number !== undefined &&
        String(values.number) !== this.operation.target
      )
        throw Error("GitHub subject mismatch");
      if (
        values.first !== undefined &&
        (!Number.isInteger(values.first) ||
          Number(values.first) < 1 ||
          Number(values.first) > 100)
      )
        throw Error("GraphQL page limit");
      if (field.selectionSet)
        for (const nested of fields(field.selectionSet))
          walk(nested, depth + 1);
    };
    const roots = fields(definition.selectionSet);
    this.rootRepositories.set(
      request,
      roots
        .filter((field) => field.name.value === "repository")
        .map((field) => field.alias?.value ?? "repository"),
    );
    if (!roots.length || roots.length > 8) throw Error("GraphQL roots denied");
    for (const root of roots) {
      const name = root.name.value,
        values = args(root);
      if (definition.operation === "query") {
        if (name === "repository") {
          if (repository(`${values.owner}/${values.name}`) !== this.repo)
            throw Error("GraphQL repository mismatch");
        } else if (name === "node") {
          if (typeof values.id !== "string" || !this.scopedIds.has(values.id))
            throw Error("Unknown scoped node");
        } else if (name === "viewer") {
          const names = root.selectionSet
            ? fields(root.selectionSet).map((field) => field.name.value)
            : [];
          if (names.some((field) => !["id", "login", "name"].includes(field)))
            throw Error("Viewer fields denied");
        } else if (name === "search") {
          if (
            typeof values.query !== "string" ||
            /\bOR\b|[()]/i.test(values.query)
          )
            throw Error("Search denied");
          const repos = [
            ...values.query.matchAll(/(?:^|\s)repo:([^\s]+)/g),
          ].map((match) => match[1]);
          if (repos.length !== 1 || repository(repos[0]!) !== this.repo)
            throw Error("Unscoped search denied");
        } else if (name === "user") {
          const actors = [
            this.account,
            ...Object.entries(this.operation.fields)
              .filter(([key]) => /assignee|reviewer/.test(key))
              .flatMap(([, value]) => String(value).split(",")),
          ];
          if (!actors.includes(String(values.login)))
            throw Error("Unscoped user lookup");
        } else if (
          name === "__type" &&
          ["pr.checks", "pr.merge"].includes(this.operation.kind)
        ) {
          if (
            ![
              "PullRequest",
              "StatusCheckRollupContextConnection",
              "WorkflowRun",
            ].includes(String(values.name))
          )
            throw Error("Schema type denied");
          const selections = root.selectionSet ? fields(root.selectionSet) : [];
          if (
            selections.some(
              (field) =>
                field.name.value !== "fields" ||
                !field.selectionSet ||
                fields(field.selectionSet).some(
                  (nested) => nested.name.value !== "name",
                ),
            )
          )
            throw Error("Schema selection denied");
        } else if (name === "organization") {
          if (String(values.login).toLowerCase() !== this.repo.split("/")[0])
            throw Error("Unscoped organization");
        } else throw Error(`GraphQL query root denied: ${name}`);
      } else if (definition.operation === "mutation") {
        if (!mutations[this.operation.kind]?.includes(name))
          throw Error("GraphQL mutation denied");
        const input = object(values.input);
        if (
          name === "mergePullRequest" &&
          (!this.expectedHead || input.expectedHeadOid !== this.expectedHead)
        )
          throw Error("Merge head approval mismatch");
        if (
          this.operation.kind === "pr.ready" &&
          name !==
            (this.operation.fields.undo
              ? "convertPullRequestToDraft"
              : "markPullRequestReadyForReview")
        )
          throw Error("Ready operation mismatch");
        if (name === "createIssue" || name === "createPullRequest") {
          if (
            typeof input.repositoryId !== "string" ||
            !this.repoIds.has(input.repositoryId)
          )
            throw Error("Unknown repository ID");
        } else {
          const ids = [
            "id",
            "issueId",
            "pullRequestId",
            "subjectId",
            "labelableId",
            "assignableId",
          ].filter((key) => input[key] !== undefined);
          if (ids.length !== 1 || !this.subjectIds.has(String(input[ids[0]!])))
            throw Error("Mutation subject mismatch");
        }
        for (const [key, value] of Object.entries(input)) {
          if (["title", "body", "baseRefName", "headRefName"].includes(key)) {
            const flag =
              key === "baseRefName"
                ? "base"
                : key === "headRefName"
                  ? "head"
                  : key;
            const expected =
              flag === "body" && this.operation.kind === "issue.close"
                ? this.operation.fields.comment
                : this.operation.fields[flag];
            if (value !== expected) throw Error("Mutation literal mismatch");
          }
          if (
            key.endsWith("Ids") &&
            Array.isArray(value) &&
            value.some(
              (id) => typeof id !== "string" || !this.scopedIds.has(id),
            )
          )
            throw Error("Mutation unscoped IDs");
        }
      } else throw Error("GraphQL subscriptions denied");
      walk(root);
    }
    payload.query = print(document);
    request.body = Buffer.from(JSON.stringify(payload));
    if (request.body.length > httpLimits.request)
      throw Error("GraphQL request limit after identity metadata");
    this.replies.set(request, { document, added });
  }
}
