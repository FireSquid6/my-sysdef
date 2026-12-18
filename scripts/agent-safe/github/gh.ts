import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { branch, oid, parseGh, repository, type Operation } from "./parser";
import { assertHostWorkerBounds } from "./bounds";
import { OperationRoutes } from "./routes";
import { readBoundedBody } from "./streams";
import { repositoryId } from "./identity";
import { assertImmutableGithubCode } from "./trusted";
import {
  githubUpstream,
  startGithubTls,
  httpLimits,
  type GithubUpstream,
} from "./tls";
import type { Credential } from "./git";
import type { HostTransport, Metadata } from "./broker";
export interface GhOptions {
  gh: string;
  git: string;
  python: string;
  account: string;
  credential: () => Promise<Credential>;
  tls: { key: string; cert: string; ca: string };
}
function compiledOperation(argv: readonly string[]): {
  operation: Operation;
  repo: string;
  head?: string;
} {
  const args = [...argv];
  if (args[0] === "repo" && args[1] === "view" && args.length === 3)
    return { operation: parseGh(args.slice(0, 2)), repo: repository(args[2]!) };
  const offset = args.indexOf("--repo");
  if (offset < 2 || !args[offset + 1] || args.lastIndexOf("--repo") !== offset)
    throw Error("Compiled repository required");
  const repo = repository(args[offset + 1]!);
  args.splice(offset, 2);
  const match = args.indexOf("--match-head-commit");
  let head: string | undefined;
  if (match >= 0) {
    head = oid(args[match + 1]!);
    args.splice(match, 2);
  }
  const operation = parseGh(args);
  if ((operation.kind === "pr.merge") !== Boolean(head))
    throw Error("Merge exact head required");
  return { operation, repo, head };
}
async function responseValue(
  upstream: GithubUpstream,
  route: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await upstream({
    method: "GET",
    path: route,
    body: new Uint8Array(),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
      : AbortSignal.timeout(30000),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error("GitHub metadata denied/redirected");
  }
  const bytes = await readBoundedBody(response.body, 1024 * 1024);
  const value = JSON.parse(bytes.toString("utf8"));
  return value;
}
async function responseJson(
  upstream: GithubUpstream,
  route: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const value = await responseValue(upstream, route, signal);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid GitHub metadata");
  return value as Record<string, unknown>;
}
// Production gh runs only with an ephemeral config and an operation-bound terminating TLS proxy.
export class GhTransport implements HostTransport {
  private busy = false;
  private fixtureUpstream: GithubUpstream | null = null;
  private fixtureDiagnostics: ((message: string) => void) | undefined;
  private readonly options: GhOptions;
  constructor(options: GhOptions) {
    if (
      ![options.gh, options.git, options.python, options.tls.ca].every(
        (value) => path.isAbsolute(value),
      )
    )
      throw Error("Pinned absolute host tools and CA required");
    this.options = { ...options, tls: { ...options.tls } };
  }
  private async upstream(signal?: AbortSignal): Promise<{
    credential: Credential;
    upstream: GithubUpstream;
  }> {
    signal?.throwIfAborted();
    if (!this.fixtureUpstream) {
      assertImmutableGithubCode();
      assertHostWorkerBounds();
    }
    const credential = await this.options.credential();
    signal?.throwIfAborted();
    if (
      credential.account !== this.options.account ||
      !credential.password ||
      /[\r\n\0]/.test(credential.password)
    )
      throw Error("Host account mismatch");
    return {
      credential,
      upstream: this.fixtureUpstream ?? githubUpstream(credential.password),
    };
  }
  async metadata(
    input: string,
    number?: string,
    inspectWorkflow = false,
    signal?: AbortSignal,
  ): Promise<Metadata> {
    const repo = repository(input);
    if (number && !/^[1-9][0-9]{0,15}$/.test(number))
      throw Error("Numeric PR metadata required");
    const { upstream } = await this.upstream(signal);
    const user = await responseJson(upstream, "/user", signal);
    if (user.login !== this.options.account)
      throw Error("Authenticated GitHub account changed");
    const info = await responseJson(upstream, `/repos/${repo}`, signal);
    if (
      typeof info.full_name !== "string" ||
      repository(info.full_name) !== repo ||
      typeof info.private !== "boolean"
    )
      throw Error("GitHub canonical repository unverified");
    const defaultBranch =
      typeof info.default_branch === "string"
        ? branch(info.default_branch)
        : "";
    let defaultTip = "";
    if (inspectWorkflow) {
      if (!defaultBranch) throw Error("Unknown live default branch");
      const tip = await responseJson(
        upstream,
        `/repos/${repo}/branches/${encodeURIComponent(defaultBranch)}`,
        signal,
      );
      defaultTip = oid((tip.commit as { sha?: string } | undefined)?.sha!);
    }
    const metadata: Metadata = {
      repository: repo,
      repositoryId: repositoryId(info.node_id),
      account: this.options.account,
      visibility: info.private ? "private" : "public",
      defaultBranch,
      defaultTip,
    };
    if (number) {
      const pr = await responseJson(
        upstream,
        `/repos/${repo}/pulls/${number}`,
        signal,
      );
      const head = pr.head as { sha?: string; repo?: { full_name?: string } },
        base = pr.base as { sha?: string; repo?: { full_name?: string } };
      if (String(pr.number) !== number || !head || !base)
        throw Error("PR identity unavailable");
      metadata.pr = {
        number,
        head: oid(head.sha!),
        base: oid(base.sha!),
        headRepository: repository(head.repo?.full_name!),
        baseRepository: repository(base.repo?.full_name!),
      };
      if (inspectWorkflow) {
        const files = await responseValue(
          upstream,
          `/repos/${repo}/pulls/${number}/files?per_page=100`,
          signal,
        );
        if (!Array.isArray(files) || files.length >= 100)
          throw Error("PR workflow inspection unsupported for >=100 files");
        metadata.pr.workflowChanged = files.some((file) => {
          if (!file || typeof file.filename !== "string")
            throw Error("Unverifiable PR files");
          return (
            file.filename.startsWith(".github/workflows/") ||
            (typeof file.previous_filename === "string" &&
              file.previous_filename.startsWith(".github/workflows/"))
          );
        });
      }
    }
    return metadata;
  }
  async execute(
    argv: readonly string[],
    expected: Metadata,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; exitCode: number }> {
    signal?.throwIfAborted();
    if (this.busy) throw Error("gh host job limit (1)");
    this.busy = true;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safe-gh-"));
    fs.chmodSync(cwd, 0o700);
    let relay: Awaited<ReturnType<typeof startGithubTls>> | undefined;
    try {
      const { operation, repo, head } = compiledOperation(argv);
      const { credential, upstream } = await this.upstream(signal);
      const verify = async (checkSignal = signal) => {
        const current = await responseJson(
          upstream,
          `/repos/${repo}`,
          checkSignal,
        );
        if (
          typeof current.full_name !== "string" ||
          repository(current.full_name) !== repo ||
          repositoryId(current.node_id) !==
            repositoryId(expected.repositoryId) ||
          expected.repository !== repo ||
          expected.account !== this.options.account ||
          typeof current.private !== "boolean" ||
          (current.private ? "private" : "public") !== expected.visibility
        )
          throw Error(
            "Repository identity/visibility changed before gh execution",
          );
        if (operation.kind === "pr.merge") {
          if (!expected.pr || current.default_branch !== expected.defaultBranch)
            throw Error("Merge default branch changed");
          const tip = await responseJson(
            upstream,
            `/repos/${repo}/branches/${encodeURIComponent(expected.defaultBranch)}`,
            checkSignal,
          );
          const pr = await responseJson(
            upstream,
            `/repos/${repo}/pulls/${operation.target}`,
            checkSignal,
          );
          const currentHead = pr.head as {
              sha?: string;
              repo?: { full_name?: string };
            },
            currentBase = pr.base as {
              sha?: string;
              repo?: { full_name?: string };
            };
          if (
            oid((tip.commit as { sha?: string } | undefined)?.sha!) !==
              expected.defaultTip ||
            currentHead?.sha !== expected.pr.head ||
            currentBase?.sha !== expected.pr.base ||
            repository(currentHead.repo?.full_name!) !== repo ||
            repository(currentBase.repo?.full_name!) !== repo
          )
            throw Error("Merge head/base/default tip changed before execute");
        }
      };
      await verify();
      const routes = new OperationRoutes(
        operation,
        repo,
        this.options.account,
        repositoryId(expected.repositoryId),
        expected.visibility,
      );
      relay = await startGithubTls({
        key: this.options.tls.key,
        cert: this.options.tls.cert,
        validate: (request) => {
          try {
            routes.validate(request);
          } catch (error) {
            this.fixtureDiagnostics?.(
              `Scope guard: ${(error as Error).message}`,
            );
            throw error;
          }
        },
        observe: (request, bytes) => routes.observe(request, bytes),
        upstream: async (request) => {
          await verify(request.signal);
          return upstream(request);
        },
      });
      const env = {
        PATH: `${path.dirname(this.options.gh)}:${path.dirname(this.options.git)}`,
        HOME: cwd,
        TMPDIR: cwd,
        GH_CONFIG_DIR: cwd,
        XDG_CONFIG_HOME: cwd,
        XDG_CACHE_HOME: cwd,
        GH_HOST: "github.com",
        GH_TOKEN: credential.password,
        GH_PROMPT_DISABLED: "1",
        GH_PAGER: "",
        GH_EDITOR: "/dev/null",
        GH_NO_UPDATE_NOTIFIER: "1",
        GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
        GH_ACCESSIBLE_COLORS: "disabled",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        LANG: "C",
        NO_COLOR: "1",
        HTTPS_PROXY: `http://127.0.0.1:${relay.port}`,
        HTTP_PROXY: `http://127.0.0.1:${relay.port}`,
        SSL_CERT_FILE: this.options.tls.ca,
      };
      // All mutation request IDs/literals are checked by routes before forwarding.
      if (head) routes.expectedHead = head;
      signal?.throwIfAborted();
      const child = spawn(
        this.options.python,
        [
          "-I",
          "-S",
          path.join(import.meta.dir, "limits.py"),
          this.options.gh,
          ...argv,
        ],
        { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout: 30000, signal },
      );
      let bytes = 0;
      const chunks: Buffer[] = [];
      const consume = (data: Buffer, retain: boolean) => {
        if (!retain)
          this.fixtureDiagnostics?.(
            data.toString().split(credential.password).join("[redacted]"),
          );
        bytes += data.length;
        if (bytes > httpLimits.response) child.kill("SIGKILL");
        else if (retain) chunks.push(data);
      };
      child.stdout.on("data", (data) => consume(data, true));
      child.stderr.on("data", (data) => consume(data, false));
      const status = await new Promise<number>((resolve, reject) => {
        child.once("error", () =>
          reject(Error("Pinned gh execution unavailable")),
        );
        child.once("close", (code) => resolve(code ?? 1));
      });
      if (bytes > httpLimits.response) throw Error("gh output limit");
      const stdout = Buffer.concat(chunks)
        .toString("utf8")
        .split(credential.password)
        .join("[redacted]");
      return { stdout, exitCode: status };
    } finally {
      await relay?.close();
      fs.rmSync(cwd, { recursive: true, force: true });
      this.busy = false;
    }
  }
}
// Tests exercise the actual pinned gh executable, but never authenticated live upstreams.
export function fixtureGhTransport(
  options: GhOptions,
  upstream: GithubUpstream,
  diagnostics?: (message: string) => void,
): GhTransport {
  const host = new GhTransport(options);
  Object.assign(host, {
    fixtureUpstream: upstream,
    fixtureDiagnostics: diagnostics,
  });
  return host;
}
