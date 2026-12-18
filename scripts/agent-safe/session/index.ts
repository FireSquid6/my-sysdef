import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import {
  observedToolResults,
  verifyPersistedToolResult,
  type PersistedToolResult,
} from "./persistence";
import { createApprovalSession } from "../approvals";
import { serveRequestChannel } from "../approvals/channel";
import {
  createAssociation,
  initializePiSession,
  initializeClaudeSession,
  loadAssociation,
  planAdapter,
  saveAssociation,
  versions,
  type Association,
} from "../adapters";
import {
  runLinux,
  stopLinuxSession,
  type HostTools,
  type LinuxSession,
} from "../linux/runner";
import { servePipeOperations } from "../auth/pipe-transport";
import { createModelForwarder, type ModelPolicy } from "../auth/transport";
import type { Policy } from "../policy";
import type { NativeAuthPlan } from "../auth/native-auth";
import {
  anthropicKeyPlaceholder,
  createAnthropicEnvForwarder,
} from "../auth/env-key";
import { isAuthfsHandle, type AuthfsHandle } from "../authfs";
import { createNativeAuthForwarder } from "../auth/native-forwarder";
import {
  isBoundedAuthWorker,
  type BoundedAuthWorker,
  type AuthWorkerReady,
} from "../opencode-auth/controller";
import { allowedOperations } from "../opencode-auth/protocol";
import { repository as githubRepository } from "../github/parser";
import { serveGithubChannel } from "../github/relay";

export interface ResolvedRuntime {
  schema: number;
  client: Association["client"];
  version: string;
  binary: string;
  attributes: string[];
  storePaths: string[];
  pathRoots: string[];
  gcRoot: string;
  manifestPath: string;
  githubRoot?: string;
  githubBinary?: string;
  githubGitRemoteBinary?: string;
  githubGitBinary?: string | null;
}
export interface GuestHelper {
  /** Fixed immutable executable: no project scripts, host PATH, or inferred runtime. */
  binary: string;
  /** Explicit selected runtime path for diagnostic positive controls, never inferred from PATH. */
  bun?: string;
  storePaths: string[];
  gcRoot: string;
}
type WorkerSessionAuth =
  | { kind: "native-worker"; provider: "anthropic" | "openai"; model: string }
  | {
      kind: "native-worker-fixture";
      fixture: "generated-credentials-only";
      provider: "anthropic" | "openai";
      model: string;
    };
export type SessionAuth =
  | WorkerSessionAuth
  | {
      kind: "fixture";
      provider: "anthropic";
      model: string;
      key: "sk-ant-fixture-not-a-real-credential";
    }
  | {
      kind: "native";
      provider: "anthropic" | "openai-codex" | "openai";
      model: string;
      plan: NativeAuthPlan;
    }
  | {
      kind: "native-fixture";
      fixture: "generated-credentials-only";
      provider: "anthropic" | "openai-codex" | "openai";
      model: string;
      plan: NativeAuthPlan;
    };
export interface SessionGithub {
  identity: { account: string; repository: string; repositoryId: string };
  handleJson(bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
}
export interface SessionInput {
  /** All arguments are supplied by the trusted host launcher, never by client messages. */
  policy: Policy;
  runtime: ResolvedRuntime;
  tools: HostTools;
  helper: GuestHelper;
  state: string;
  auth: SessionAuth;
  /** Only a branded selected-only mediated handle; never a raw directory/path grant. */
  authView?: AuthfsHandle;
  /** The producer brand excludes unbounded SDK callbacks and unverified units. */
  authWorker?: BoundedAuthWorker;
  /** Trusted bounded service factory; shared host capability authority/registry stays in its closure. */
  github?: (
    association: Readonly<Association>,
    signal: AbortSignal,
  ) => Promise<SessionGithub>;
  tls: { key: string; cert: string; ca: string };
  /** Trusted OS account home and injected monotonic clock, never guest-supplied. */
  access?: {
    home: string;
    now: () => number;
    schedule?: (tick: () => void) => () => void;
    protectedPaths?: readonly string[];
  };
  /** Trusted fixture upstream injection; never an endpoint received from the guest. */
  upstream?: (url: string, init: RequestInit) => Promise<Response>;
  /** Only the transport's fixed refusal catalogue, never provider bodies or credentials. */
  onRefusal?: (reason: string) => void;
}
type RestartPlan = Awaited<
  ReturnType<ReturnType<typeof createApprovalSession>["host"]["restartPlan"]>
>;

export interface SessionRun {
  boundary: LinuxSession;
  completed: Promise<number>;
  stop(): Promise<void>;
}
const within = (root: string, target: string) =>
  target === root || target.startsWith(root + "/");
const storeRoot = /^\/nix\/store\/[a-z0-9]{32}-[^/\x00-\x1f]+$/;
function privateDirectory(directory: string): void {
  const info = fs.lstatSync(directory);
  if (
    fs.realpathSync(directory) !== directory ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o700
  )
    throw Error(
      "Session control directory must be canonical, owned and mode 0700",
    );
}
function rooted(roots: string[], gcRoot: string): void {
  if (
    !roots.length ||
    new Set(roots).size !== roots.length ||
    roots.some((root) => !storeRoot.test(root))
  )
    throw Error("Exact immutable helper/runtime closure required");
  if (
    !fs.lstatSync(gcRoot).isSymbolicLink() ||
    !roots.includes(fs.realpathSync(gcRoot))
  )
    throw Error("Session closure requires a retained GC root");
}
function put(filename: string, content: string): void {
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filename, content, { mode: 0o600, flag: "wx" });
}
export function getNativeSessionSupport(
  client: Association["client"],
  provider: string,
  authSource: "native_store" | "anthropic_api_key_env" = "native_store",
): { ready: boolean; blockers: string[] } {
  if (
    authSource === "anthropic_api_key_env" &&
    provider === "anthropic" &&
    (client === "pi" || client === "claude")
  )
    return { ready: true, blockers: [] };
  if (
    authSource === "native_store" &&
    ((provider === "anthropic" &&
      ["pi", "claude", "opencode"].includes(client)) ||
      (client === "pi" && provider === "openai-codex") ||
      (client === "opencode" && provider === "openai"))
  )
    return { ready: true, blockers: [] };
  return {
    ready: false,
    blockers: ["Unsupported native authentication route."],
  };
}
type SupportedAuth =
  | (WorkerSessionAuth & { selected: AuthWorkerReady })
  | Extract<SessionAuth, { kind: "fixture" }>
  | (Extract<SessionAuth, { kind: "native" | "native-fixture" }> & {
      provider: Association["provider"];
    });
function supported(input: SessionInput): SupportedAuth {
  const auth = input.auth;
  if (auth.kind === "native-worker" || auth.kind === "native-worker-fixture") {
    if (
      auth.kind === "native-worker" &&
      !getNativeSessionSupport(input.policy.client, auth.provider).ready
    )
      throw Error(
        "Native auth integration unavailable: bounded worker session proof pending",
      );
    if (
      auth.kind === "native-worker-fixture" &&
      auth.fixture !== "generated-credentials-only"
    )
      throw Error("Native fixture mode is tests only");
    const worker = input.authWorker;
    if (!isBoundedAuthWorker(worker))
      throw Error("Branded bounded native auth worker required");
    const selected = worker.ready;
    if (
      input.policy.client !== "opencode" ||
      !input.policy.route ||
      input.policy.route.authSource !== "native_store" ||
      input.policy.route.provider !== auth.provider ||
      input.policy.route.model !== auth.model ||
      !input.policy.route.allowedModels.includes(auth.model) ||
      selected.provider !== auth.provider ||
      !selected.guestPrepared ||
      selected.guestDirectory !== path.join(input.state, "data") ||
      input.authView ||
      input.upstream
    )
      throw Error(
        "Native worker does not match trusted route and fresh private state",
      );
    return { ...auth, selected: structuredClone(selected) };
  }
  if (input.authWorker)
    throw Error("Native worker requires its explicit authentication mode");
  if (auth.kind === "fixture") {
    if (
      auth.provider !== "anthropic" ||
      auth.key !== "sk-ant-fixture-not-a-real-credential"
    )
      throw Error("Unsupported fixture authentication");
    if (input.authView)
      throw Error("Fixture API credentials cannot import a host auth view");
    return auth;
  }
  const plan = auth.plan;
  if (
    auth.kind === "native-fixture" &&
    (auth.fixture !== "generated-credentials-only" ||
      plan?.authSource !== "native_store")
  )
    throw Error("Native fixture mode is tests only");
  if (
    auth.kind === "native" &&
    plan?.authSource === "native_store" &&
    !getNativeSessionSupport(input.policy?.client, auth.provider).ready
  )
    throw Error(
      "Native auth integration unavailable for this native store route",
    );
  if (
    !plan?.credentialSchemaVerified ||
    !input.policy?.route ||
    auth.provider === "openai" ||
    input.policy.client === "opencode"
  )
    throw Error(
      "Native auth integration unavailable for this validated mode; no API-key fallback",
    );
  const route = input.policy.route;
  if (
    route.provider !== auth.provider ||
    route.model !== auth.model ||
    route.authSource !== plan.authSource ||
    JSON.stringify(route.allowedModels) !==
      JSON.stringify(plan.policy.models) ||
    plan.authMounts.length !== 0
  )
    throw Error("Native authentication plan does not match the trusted route");
  const expectedOperations =
    auth.provider === "openai-codex"
      ? ["codex.responses", "codex.refresh"]
      : [
          "anthropic.messages",
          "anthropic.betaMessages",
          ...(plan.authType === "oauth" ? ["anthropic.refresh"] : []),
        ];
  if (
    plan.policy.operations.length !== expectedOperations.length ||
    !plan.policy.operations.every((operation) =>
      expectedOperations.includes(operation),
    )
  )
    throw Error("Unreviewed native model operation policy");
  if (plan.authSource === "anthropic_api_key_env") {
    if (
      JSON.stringify(plan.clientEnv) !==
      JSON.stringify({ ANTHROPIC_API_KEY: anthropicKeyPlaceholder })
    )
      throw Error(
        "Native environment plan must contain only the unusable placeholder",
      );
    if (
      auth.provider !== "anthropic" ||
      plan.authType !== "api_key" ||
      plan.enforcementRequired !== "host-env-key-injection" ||
      plan.authFs ||
      plan.privateAuthLink ||
      input.authView
    )
      throw Error("Invalid environment authentication plan");
  } else {
    const view = input.authView;
    const expectedEnvironment =
      input.policy.client === "claude" && plan.authFs
        ? {
            CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(
              plan.authFs.canonicalMountPath,
              "credentials",
            ),
          }
        : {};
    if (JSON.stringify(plan.clientEnv) !== JSON.stringify(expectedEnvironment))
      throw Error("Native store mode cannot import unrelated auth environment");
    if (
      !["pi", "claude"].includes(input.policy.client) ||
      (input.policy.client === "claude" &&
        (!input.policy.route.outsideSecurestorageConfirmed ||
          auth.provider !== "anthropic")) ||
      !(
        plan.authType === "oauth" ||
        (input.policy.client === "pi" &&
          auth.provider === "anthropic" &&
          plan.authType === "api_key")
      ) ||
      plan.enforcementRequired !== "mediated-authfs" ||
      !plan.authFs ||
      !isAuthfsHandle(view) ||
      !within(input.state, view.source) ||
      view.client !== input.policy.client ||
      view.provider !== auth.provider ||
      view.authType !== plan.authType ||
      plan.authFs.client !== input.policy.client ||
      plan.authFs.provider !== auth.provider ||
      view.destination !== plan.authFs.canonicalMountPath ||
      (input.policy.client === "pi" &&
        plan.privateAuthLink?.target !== plan.authFs.sourceAuthPath) ||
      plan.authFs.fileName !==
        (input.policy.client === "pi"
          ? "auth.json"
          : "credentials/.credentials.json") ||
      path.join(view.destination, plan.authFs.fileName) !==
        plan.authFs.sourceAuthPath
    )
      throw Error(
        "Native auth integration unavailable: validated selected-only mediated view required",
      );
  }
  return { ...auth, provider: auth.provider };
}

/** Creates private host authority once. The data/config subtrees are the only guest mounts. */
export function createSession(options: SessionInput) {
  const input = { ...options, tls: structuredClone(options.tls) };
  const acceptedAuth = supported(input);
  const protectedPaths = [
    ...(input.access?.protectedPaths ?? []),
    ...("selected" in acceptedAuth
      ? acceptedAuth.selected.protectedPaths
      : "plan" in acceptedAuth
        ? acceptedAuth.plan.protectedPaths
        : []),
  ];
  privateDirectory(input.state);
  const githubEnabled = input.policy.github?.enabled === true;
  if (Boolean(input.github) !== githubEnabled)
    throw Error(
      "Scoped GitHub requires its trusted enabled policy and bounded service factory",
    );
  const expectedRepository = githubEnabled
    ? githubRepository(input.policy.github.repository as string)
    : undefined;
  for (const grant of input.policy.grants) {
    if (within(grant.path, input.state) || within(input.state, grant.path))
      throw Error("Private authorization state must stay outside all grants");
    if (
      protectedPaths.some(
        (root) => within(root, grant.path) || within(grant.path, root),
      )
    )
      throw Error(
        "Baseline grant overlaps a trusted protected auth/control path",
      );
  }
  const nativeAuthView = input.authView
    ? structuredClone({
        client: input.authView.client,
        provider: input.authView.provider,
        source: input.authView.source,
        destination: input.authView.destination,
        identity: input.authView.identity,
      })
    : undefined;
  const snapshot = structuredClone({
    policy: input.policy,
    runtime: input.runtime,
    helper: input.helper,
    auth: acceptedAuth,
    tools: input.tools,
    access: input.access
      ? {
          home: input.access.home,
          protectedPaths,
        }
      : undefined,
    nativeAuthView,
  });
  const { policy, runtime, helper, auth } = snapshot;
  const { python, bwrap, systemdRun, systemctl } = snapshot.tools;
  const tools = { python, bwrap, systemdRun, systemctl };
  if (
    runtime.schema !== 1 ||
    runtime.client !== policy.client ||
    runtime.version !== versions[policy.client] ||
    JSON.stringify(runtime.attributes) !== JSON.stringify(policy.packages)
  )
    throw Error("Resolved runtime does not match trusted policy");
  rooted(runtime.storePaths, runtime.gcRoot);
  rooted(helper.storePaths, helper.gcRoot);
  if (
    !runtime.storePaths.includes(runtime.manifestPath) ||
    !runtime.storePaths.some((root) => within(root, runtime.binary)) ||
    !helper.storePaths.some((root) => within(root, helper.binary)) ||
    (helper.bun !== undefined &&
      !helper.storePaths.some((root) => within(root, helper.bun!))) ||
    runtime.pathRoots.some(
      (entry) => !runtime.storePaths.some((root) => within(root, entry)),
    )
  )
    throw Error("Executable/PATH outside selected immutable closure");
  if (
    githubEnabled &&
    (!runtime.githubRoot ||
      !runtime.storePaths.includes(runtime.githubRoot) ||
      runtime.githubBinary !== runtime.githubRoot + "/bin/gh" ||
      runtime.githubGitRemoteBinary !==
        runtime.githubRoot + "/bin/git-remote-agent-safe" ||
      !runtime.pathRoots.includes(runtime.githubRoot + "/bin") ||
      (runtime.githubGitBinary !== null &&
        (typeof runtime.githubGitBinary !== "string" ||
          !runtime.pathRoots.some(
            (root) => path.join(root, "git") === runtime.githubGitBinary,
          ) ||
          !runtime.storePaths.some((root) =>
            within(root, runtime.githubGitBinary!),
          ))))
  )
    throw Error(
      "Scoped GitHub executable metadata is outside the explicit selected runtime",
    );
  const lock = fs.openSync(
    path.join(input.state, "supervisor.lock"),
    "wx",
    0o600,
  );
  try {
    const association = createAssociation({
      client: policy.client,
      binary: runtime.binary,
      cwd: policy.cwd,
      root: "/agent-safe",
      path: runtime.pathRoots.join(":"),
      provider: auth.provider,
      model: auth.model,
      authMethod: "selected" in auth ? auth.selected.method : undefined,
    });
    const saved = path.join(input.state, "association.json");
    saveAssociation(saved, association);
    put(path.join(input.state, "authorization.json"), JSON.stringify(snapshot));
    fs.mkdirSync(path.join(input.state, "config"), { mode: 0o700 });
    if ("selected" in auth) privateDirectory(path.join(input.state, "data"));
    else fs.mkdirSync(path.join(input.state, "data"), { mode: 0o700 });
    const initial = planAdapter(association, false);
    for (const file of initial.readonlyFiles)
      put(
        path.join(
          input.state,
          "config",
          path.relative("/agent-safe/config", file.path),
        ),
        file.content,
      );
    fs.mkdirSync(path.join(input.state, "config/home"), { mode: 0o700 });
    fs.mkdirSync(path.join(input.state, "config/xdg"), {
      recursive: true,
      mode: 0o700,
    });
    put(path.join(input.state, "config/ca.pem"), input.tls.ca);
    if (association.client === "pi") {
      initializePiSession(association, path.join(input.state, "data"));
      if ("plan" in auth && auth.plan.authSource === "anthropic_api_key_env") {
        put(path.join(input.state, "data/env-auth/auth.json"), "{}");
        fs.symlinkSync(
          "/agent-safe/state/env-auth/auth.json",
          path.join(input.state, "config/pi/auth.json"),
        );
      } else if ("plan" in auth && auth.plan.privateAuthLink) {
        fs.symlinkSync(
          auth.plan.privateAuthLink.target,
          path.join(input.state, "config/pi/auth.json"),
        );
      } else if (auth.kind === "fixture") {
        // Fixture credentials use the native canonical writable lock/store path, never host auth.
        put(
          path.join(input.state, "data/fixture-auth/auth.json"),
          JSON.stringify({ anthropic: { type: "api_key", key: auth.key } }),
        );
        fs.symlinkSync(
          "/agent-safe/state/fixture-auth/auth.json",
          path.join(input.state, "config/pi/auth.json"),
        );
      }
    }
    if (association.client === "claude")
      initializeClaudeSession(association, path.join(input.state, "data"));
    let active: SessionRun | undefined;
    let closed = false;
    let authFailed = false;
    let closing: Promise<void> | undefined;
    let launching = false;
    let launched = false;
    let starting: Promise<SessionRun> | undefined;
    let upgrading: Promise<SessionRun> | undefined;
    let restarting = false;

    const cancellation = new AbortController();
    const observed = new Map<string, PersistedToolResult>();
    const appliedRequests = new Set<string>();
    let readyToRestart = false;
    let restartObservationEnabled = false;
    let observationSignal: AbortSignal | undefined;
    let stopObservation: (() => void) | undefined;
    let generation = 0;
    let transitionFrom: number | undefined;
    const verifications = new Set<Promise<boolean>>();
    let awaitingRestart:
      | { resolve(): void; reject(error: unknown): void }
      | undefined;
    const failAuthentication = () => {
      if (closed) return;
      authFailed = true;
      cancellation.abort();
      active?.boundary.process.stdin.end();
      awaitingRestart?.reject(Error("Native authentication failed"));
      awaitingRestart = undefined;
    };

    void input.authView?.violation.then(failAuthentication);
    void input.authWorker?.exited.then(failAuthentication, failAuthentication);
    let githubService: SessionGithub | undefined;
    let githubStarting: Promise<SessionGithub> | undefined;
    const github = () => {
      if (!input.github) return undefined;
      githubStarting ??= input
        .github(structuredClone(association), cancellation.signal)
        .then((service) => {
          githubService = service;
          if (
            closed ||
            service.identity.repository !== expectedRepository ||
            !service.identity.account ||
            !service.identity.repositoryId
          )
            throw Error(
              "Scoped GitHub identity does not match trusted workspace",
            );
          return service;
        });
      return githubStarting;
    };
    const modelPolicy: ModelPolicy =
      "selected" in auth
        ? {
            operations: [...allowedOperations(auth.selected)],
            models: [...policy.route!.allowedModels],
            maxConcurrent: 1,
          }
        : "plan" in auth
          ? auth.plan.policy
          : {
              operations: ["anthropic.messages", "anthropic.betaMessages"],
              models: [auth.model],
              maxConcurrent: 1,
            };
    const forward =
      "plan" in auth && auth.plan.authSource === "anthropic_api_key_env"
        ? createAnthropicEnvForwarder(modelPolicy, input.upstream)
        : createModelForwarder(
            modelPolicy,
            input.upstream,
            "selected" in auth
              ? {
                  nativeAuth: (request) => input.authWorker!.forward(request),
                }
              : input.authView
                ? {
                    nativeAuth: createNativeAuthForwarder(
                      {
                        client: input.authView.client,
                        provider: input.authView.provider,
                      },
                      input.authView,
                    ),
                  }
                : {},
          );
    const approvals = input.access
      ? createApprovalSession({
          session: association.wrapperID,
          client: policy.client,
          project: policy.project,
          cwd: policy.cwd,
          home: input.access.home,
          now: input.access.now,
          python: tools.python,
          baseline: policy.grants.map((grant) => ({
            ...grant,
            recursive: true,
          })),
          protectedPaths: [
            input.state,
            runtime.gcRoot,
            helper.gcRoot,
            ...protectedPaths,
            ...(input.authView
              ? [
                  input.authView.source,
                  input.authView.destination,
                  path.dirname(input.authView.source),
                ]
              : []),
            ...("plan" in auth && auth.plan.authFs
              ? [
                  auth.plan.authFs.sourceAuthPath,
                  auth.plan.authFs.canonicalMountPath,
                ]
              : []),
          ],
        })
      : undefined;
    const persistedPlan = async (
      plan: RestartPlan,
      wait = false,
      signal = cancellation.signal,
    ): Promise<boolean> => {
      signal.throwIfAborted();
      const exact = loadAssociation(saved);
      for (const request of plan.requests) {
        const result = observed.get(request.id);
        if (!result) return false;
        const verification = verifyPersistedToolResult({
          ...result,
          python: tools.python,
          state: input.state,
          association: exact,
          signal,
          wait,
        });
        verifications.add(verification);
        try {
          if (!(await verification)) return false;
        } finally {
          verifications.delete(verification);
        }
      }
      return true;
    };
    let cancelTick: (() => void) | undefined;
    const startClock = () => {
      if (!approvals || cancelTick) return;
      if (input.access?.schedule)
        cancelTick = input.access.schedule(() => approvals.host.tick());
      else {
        const timer = setInterval(() => approvals.host.tick(), 1000);
        timer.unref();
        cancelTick = () => clearInterval(timer);
      }
    };
    const stopClock = () => {
      cancelTick?.();
      cancelTick = undefined;
    };
    const start = async (
      prompt?: string,
      approved?: RestartPlan,
    ): Promise<SessionRun> => {
      if (
        closed ||
        authFailed ||
        launching ||
        active ||
        (input.authWorker && !isBoundedAuthWorker(input.authWorker))
      )
        throw Error(
          "Session already active, closed, or native authentication unavailable",
        );
      launching = true;
      const runGeneration = ++generation;
      let boundary: LinuxSession | undefined;
      let pendingRun: SessionRun | undefined;
      let transport: ReturnType<typeof servePipeOperations> | undefined;
      let detachAccess: (() => void) | undefined;
      let githubChannel: ReturnType<typeof serveGithubChannel> | undefined;
      let intentionalAccessClose = false;
      const closeAccess = () => {
        intentionalAccessClose = true;
        detachAccess?.();
      };
      try {
        const scopedGithub = await github();
        startClock();
        if (!approved && (await approvals?.host.restartPlan())?.grants.length)
          throw Error(
            "Use the persisted native result barrier to apply approved grants",
          );
        await stopLinuxSession(input.state, tools);
        const exact = loadAssociation(saved);
        const plan = planAdapter(
          exact,
          launched,
          prompt,
          path.join(input.state, "data"),
        );
        const env = {
          ...plan.env,
          ...(auth.kind === "fixture"
            ? { ANTHROPIC_API_KEY: auth.key }
            : "plan" in auth
              ? auth.plan.clientEnv
              : {}),
        };
        if (exact.client === "claude")
          plan.command.splice(
            1,
            0,
            "--allowedTools",
            "Bash,Read,Write,Edit",
            "--permission-mode",
            "dontAsk",
          );
        if (exact.client === "opencode") plan.command.splice(2, 0, "--auto");
        const launchFile = path.join(input.state, "config/launch.json");
        // Only the stopped trusted supervisor replaces launch config; never derive it from guest data.
        const temporary = path.join(input.state, "launch.tmp");
        put(
          temporary,
          JSON.stringify({
            client: exact.client,
            argv: plan.command,
            env,
            cwd: plan.cwd,
            key: input.tls.key,
            cert: input.tls.cert,
            policy: modelPolicy,
            access: approvals ? { session: association.wrapperID } : undefined,
            github: scopedGithub
              ? {
                  session: association.wrapperID,
                  repository: expectedRepository,
                  gitBinary: runtime.githubGitBinary,
                }
              : undefined,
          }),
        );
        fs.renameSync(temporary, launchFile);
        boundary = await runLinux(
          {
            grants: policy.grants,
            closure: [
              ...new Set([...runtime.storePaths, ...helper.storePaths]),
            ],
            path: runtime.pathRoots,
            argv: [helper.binary],
            cwd: policy.cwd,
            state: input.state,
            limits: policy.limits.linux_hard,
            trustedState: true,
            nativeConfigLocks: policy.client === "pi" ? "pi" : undefined,
            env:
              policy.client === "pi"
                ? { PI_CODING_AGENT_DIR: "/agent-safe/config/pi" }
                : undefined,
            relay: true,
            access: !!approvals,
            github: !!scopedGithub,
            approvedGrants: approved?.grants,
            approvalSession: approved?.session,
            nativeAuthViews: nativeAuthView ? [nativeAuthView] : undefined,
          },
          tools,
        );
        transport = servePipeOperations(
          {
            input: boundary.relayRequests,
            write: (bytes) => boundary!.relayResponse(bytes),
          },
          modelPolicy,
          async (request) => {
            if (
              closed ||
              authFailed ||
              readyToRestart ||
              runGeneration !== generation ||
              transitionFrom === runGeneration
            )
              throw Error("Stale or pending session transition");
            for (const result of observedToolResults(request)) {
              observed.delete(result.requestID);
              observed.set(result.requestID, result);
              if (observed.size > 128)
                observed.delete(observed.keys().next().value!);
            }
            if (restartObservationEnabled && approvals) {
              const plan = await approvals.host.restartPlan();
              if (
                closed ||
                runGeneration !== generation ||
                transitionFrom === runGeneration
              )
                throw Error("Stale session restart observation");
              const signal = AbortSignal.any([
                cancellation.signal,
                request.signal,
                ...(observationSignal ? [observationSignal] : []),
              ]);
              if (
                plan.requests.some((item) => !appliedRequests.has(item.id)) &&
                plan.requests.every((item) => observed.has(item.id)) &&
                (await persistedPlan(plan, true, signal))
              ) {
                if (
                  closed ||
                  runGeneration !== generation ||
                  transitionFrom === runGeneration ||
                  !restartObservationEnabled
                )
                  throw Error("Stale session restart observation");
                readyToRestart = true;
                const pending = awaitingRestart;
                awaitingRestart = undefined;
                pending?.resolve();
                // Hold before upstream forwarding: the trusted controller owns the scope transition.
                return await new Promise<Response>((_resolve, reject) => {
                  const abort = () =>
                    reject(
                      Error(
                        "Approved restart stopped the previous model request",
                      ),
                    );
                  if (request.signal.aborted) abort();
                  else
                    request.signal.addEventListener("abort", abort, {
                      once: true,
                    });
                });
              }
            }
            return forward(request);
          },
          input.onRefusal,
        );
        const ownedBoundary = boundary,
          ownedTransport = transport;
        if (approvals) {
          const response = new Writable({
            write(bytes, _encoding, callback) {
              void ownedBoundary.accessResponse(bytes).then(
                () => callback(),
                (error) => callback(error),
              );
            },
          });
          detachAccess = serveRequestChannel(
            ownedBoundary.accessRequests,
            response,
            association.wrapperID,
            approvals.request,
            () => {
              if (intentionalAccessClose) return;
              void approvals.host.close().catch(() => {});
              ownedBoundary.process.stdin.end();
            },
          );
        }
        if (scopedGithub)
          githubChannel = serveGithubChannel(
            ownedBoundary.githubRequests,
            (bytes) => ownedBoundary.githubResponse(bytes),
            (bytes, signal) => scopedGithub.handleJson(bytes, signal),
          );
        let stopping: Promise<void> | undefined;
        const requestStop = () => {
          stopping ??= ownedBoundary.stop();
          // Completion below reports a stop failure; observing early avoids an unhandled rejection.
          void stopping.catch(() => {});
          return stopping;
        };
        const completed = ownedBoundary.exited.finally(async () => {
          stopClock();
          closeAccess();
          ownedTransport.close();
          // Clean lane EOF revokes that lane, not the native process's pending teardown.
          const lanes = await Promise.allSettled([
            ownedTransport.closed,
            githubChannel?.close(),
            githubChannel?.closed,
          ]);
          await requestStop();
          active = undefined;
          const failure = lanes.find((lane) => lane.status === "rejected");
          if (failure?.status === "rejected") throw failure.reason;
          if (authFailed) throw Error("Native authentication failed");
        });
        // A caller can consume PTY/enforcement before awaiting completion; preserve its rejection.
        void completed.catch(() => {});
        const run = {
          boundary,
          completed,
          stop: async () => {
            await requestStop();
            await completed;
          },
        };
        active = run;
        pendingRun = run;
        if (approved) {
          if (!approvals || !approved.grants.length)
            throw Error("No approved descriptors to transfer");
          const bootstrap = await boundary.bootstrap;
          if (!bootstrap)
            throw Error("Approved descriptor bootstrap unavailable");
          const directory = fs.mkdtempSync(path.join(input.state, "pins-"));
          const token = randomBytes(32).toString("hex");
          try {
            const transfer = approvals.host.transferGrants({
              directory,
              workerPid: bootstrap.pid,
              token,
              requestIds: approved.requests.map((request) => request.id),
            });
            await transfer.ready;
            for (const request of approved.requests)
              appliedRequests.add(request.id);
            boundary.providePins({
              directory,
              token,
              session: association.wrapperID,
            });
            await transfer.complete;
          } finally {
            fs.rmSync(directory, { recursive: true, force: true });
          }
        }
        await boundary.enforced;
        launched = true;
        return run;
      } catch (error) {
        stopClock();
        closeAccess();
        transport?.close();
        await githubChannel?.close();
        if (pendingRun) await pendingRun.stop();
        else if (boundary) {
          await boundary.stop();
          await boundary.exited;
        }
        throw error;
      } finally {
        launching = false;
      }
    };
    const begin = (prompt?: string, approved?: RestartPlan) => {
      if (closed || launching || active)
        return Promise.reject(Error("Session already active or closed"));
      starting = start(prompt, approved);
      return starting;
    };
    return {
      association: structuredClone(association),
      /** Host-only capability; never serialize it or expose it through a guest route. */
      approvals: approvals?.host,
      launch: (prompt?: string) => {
        if (restarting)
          return Promise.reject(Error("Approved restart is pending"));
        return begin(prompt);
      },
      async waitForApprovedRestart(signal?: AbortSignal): Promise<void> {
        if (closed || authFailed)
          throw Error("Session closed or native authentication unavailable");
        signal?.throwIfAborted();
        if (awaitingRestart)
          throw Error("A restart observer is already registered");
        if (signal !== observationSignal) {
          stopObservation?.();
          observationSignal = signal;
          const abort = () => {
            restartObservationEnabled = false;
            awaitingRestart?.reject(
              signal?.reason ?? Error("Restart observer aborted"),
            );
            awaitingRestart = undefined;
          };
          signal?.addEventListener("abort", abort, { once: true });
          stopObservation = () => signal?.removeEventListener("abort", abort);
        }
        restartObservationEnabled = true;
        if (readyToRestart) return;
        return new Promise<void>((resolve, reject) => {
          awaitingRestart = { resolve, reject };
        });
      },
      restartApproved(prompt?: string): Promise<SessionRun> {
        if (closed || launching || restarting || !approvals)
          return Promise.reject(Error("Approval restart unavailable"));
        restarting = true;
        readyToRestart = false;
        transitionFrom = generation;
        upgrading = (async () => {
          const plan = await approvals.host.restartPlan();
          if (!plan.requests.length) throw Error("No approved session grants");
          if (!(await persistedPlan(plan)))
            throw Error(
              "Approved tool result is not observed and persisted in the exact native conversation",
            );
          if (active) await active.stop();
          readyToRestart = false;
          return begin(prompt, plan);
        })().finally(() => {
          restarting = false;
          transitionFrom = undefined;
        });
        return upgrading;
      },
      /** Stop and await the entire previous scope before an exact-ID resume. */
      async restart(prompt?: string) {
        if (launching || restarting)
          throw Error("Cannot restart while launch is pending");
        if (!launched)
          throw Error("Cannot resume a session that never launched");
        if ((await approvals?.host.restartPlan())?.grants.length)
          throw Error(
            "Approved grants require restartApproved with exact persisted native tool results",
          );
        if (active) await active.stop();
        return begin(prompt);
      },
      close(): Promise<void> {
        if (closing) return closing;
        closed = true;
        cancellation.abort();
        restartObservationEnabled = false;
        stopObservation?.();
        if (awaitingRestart) {
          awaitingRestart.reject(Error("Session closed"));
          awaitingRestart = undefined;
        }
        stopClock();
        closing = (async () => {
          let cleaned = false;
          try {
            // Launch/restart callers retain their own failures; cleanup still waits for every child.
            await Promise.allSettled([
              starting,
              upgrading,
              githubStarting,
              ...verifications,
            ]);
            if (active) await active.stop();
            else await stopLinuxSession(input.state, tools);
            const resources = await Promise.allSettled([
              input.authView?.close(),
              input.authWorker?.close(),
              githubService?.close(),
            ]);
            const failure = resources.find(
              (result) => result.status === "rejected",
            );
            if (failure?.status === "rejected") throw failure.reason;
            cleaned = true;
          } finally {
            await approvals?.host.close();
            fs.closeSync(lock);
            if (cleaned)
              fs.unlinkSync(path.join(input.state, "supervisor.lock"));
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    fs.closeSync(lock);
    fs.unlinkSync(path.join(input.state, "supervisor.lock"));
    throw error;
  }
}
