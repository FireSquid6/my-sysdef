// Guest-only Git remote helper. Never imports the host worker or credentials.
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { branch, oid, repository } from "./parser";
import { readBoundedBody } from "./streams";
const packLimit = 8 * 1024 * 1024;
const missingGit = "Scoped Git unavailable: select a profile that includes Git";
const missingChannel =
  "Scoped Git request channel unavailable: launch through agent-safe";
type GitRequest =
  | { kind: "git-refs" }
  | { kind: "git-fetch"; branch: string }
  | {
      kind: "git-push";
      branch: string;
      old: string | null;
      commit: string;
      pack: string;
    };
export async function runRemoteHelper(
  argv = process.argv.slice(2),
): Promise<void> {
  const git = process.env.AGENT_SAFE_GIT_BIN;
  if (!git || !path.isAbsolute(git)) throw Error(missingGit);
  if (argv.length !== 2) throw Error("Scoped Git helper invocation required");
  const port = Number(process.env.AGENT_SAFE_REQUEST_PORT),
    session = process.env.AGENT_SAFE_SESSION,
    configuredRepo = process.env.AGENT_SAFE_REPOSITORY,
    gitDir = process.env.GIT_DIR;
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !session ||
    session.length > 256 ||
    !configuredRepo ||
    !gitDir
  )
    throw Error(missingChannel);
  const repo = repository(argv[1]!.replace(/^agent-safe::/, ""));
  if (repo !== repository(configuredRepo))
    throw Error("Git repository differs from launch workspace");
  const local = (args: string[], input?: Uint8Array) => {
    const result = spawnSync(git, ["-c", "core.hooksPath=/dev/null", ...args], {
      input,
      maxBuffer: packLimit + 1,
      timeout: 30000,
      env: {
        PATH: path.dirname(git),
        HOME: process.env.HOME ?? "/tmp",
        GIT_DIR: gitDir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_REPLACE_OBJECTS: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0 || result.stdout.length > packLimit)
      throw Error("Scoped local Git object operation failed or exceeded limit");
    return result.stdout;
  };
  async function request(payload: GitRequest): Promise<unknown> {
    const response = await fetch(`http://127.0.0.1:${port}/github`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session, repository: repo, ...payload }),
      redirect: "error",
      signal: AbortSignal.timeout(120000),
    });
    const bytes = await readBoundedBody(response.body, 12 * 1024 * 1024);
    if (response.status !== 200)
      throw Error("Scoped Git operation denied or unavailable");
    return JSON.parse(bytes.toString("utf8"));
  }
  let refs = new Map<string, string>();
  async function list() {
    const result = (await request({ kind: "git-refs" })) as {
      refs?: Record<string, string>;
      defaultBranch?: string | null;
    };
    if (
      !result ||
      !result.refs ||
      typeof result.refs !== "object" ||
      Array.isArray(result.refs) ||
      Object.keys(result.refs).length > 1024
    )
      throw Error("Invalid scoped Git refs");
    refs = new Map(
      Object.entries(result.refs).map(([name, tip]) => [
        branch(name),
        oid(tip),
      ]),
    );
    for (const [name, tip] of refs)
      process.stdout.write(`${tip} refs/heads/${name}\n`);
    if (result.defaultBranch)
      process.stdout.write(
        `@refs/heads/${branch(result.defaultBranch)} HEAD\n`,
      );
    process.stdout.write("\n");
  }
  async function fetchRefs(lines: string[]) {
    if (lines.length > 16) throw Error("Fetch batch exceeds 16 branches");
    for (const line of lines) {
      const match = /^fetch ([a-f0-9]{40}) refs\/heads\/(.+)$/.exec(line);
      if (!match) throw Error("Only advertised branch fetches are supported");
      const name = branch(match[2]!);
      if (refs.get(name) !== match[1])
        throw Error("Fetch not advertised by scoped broker");
      const result = (await request({ kind: "git-fetch", branch: name })) as {
        commit?: string;
        pack?: string;
      };
      if (
        !result ||
        result.commit !== match[1] ||
        typeof result.pack !== "string" ||
        result.pack.length > Math.ceil(packLimit / 3) * 4 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(result.pack)
      )
        throw Error("Invalid scoped fetch result");
      const pack = Buffer.from(result.pack, "base64");
      if (pack.length > packLimit || pack.subarray(0, 4).toString() !== "PACK")
        throw Error("Invalid scoped pack");
      local(["index-pack", "--stdin", "--strict"], pack);
    }
    process.stdout.write("\n");
  }
  async function pushRef(lines: string[]) {
    if (lines.length !== 1) throw Error("Only one exact branch push at a time");
    const match = /^push ([^:]+):refs\/heads\/(.+)$/.exec(lines[0]!);
    if (!match || match[1]!.startsWith("+"))
      throw Error("Force/delete/tag/refspec pushes unsupported");
    const source = match[1]!;
    if (source !== "HEAD" && !/^[a-f0-9]{40}$/.test(source))
      branch(source.startsWith("refs/heads/") ? source.slice(11) : source);
    const name = branch(match[2]!);
    const commit = oid(
      local(["rev-parse", "--verify", "--end-of-options", `${source}^{commit}`])
        .toString()
        .trim(),
    );
    const pack = local(
      ["pack-objects", "--stdout", "--revs"],
      Buffer.from(`${commit}\n`),
    );
    const result = (await request({
      kind: "git-push",
      branch: name,
      old: refs.get(name) ?? null,
      commit,
      pack: pack.toString("base64"),
    })) as { ok?: boolean };
    if (result?.ok !== true) throw Error("Scoped push not confirmed");
    process.stdout.write(`ok refs/heads/${name}\n\n`);
  }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let bytes = 0,
    commands = 0,
    overflow = false;
  process.stdin.on("data", (chunk) => {
    bytes += chunk.length;
    if (bytes > 65536) {
      overflow = true;
      input.close();
      process.stdin.pause();
    }
  });
  let batch: string[] = [];
  try {
    for await (const line of input) {
      if (++commands > 128 || line.length > 4096)
        throw Error("Git helper request limit");
      if (!line) {
        if (!batch.length) continue;
        const pending = batch;
        batch = [];
        if (pending[0]!.startsWith("fetch ")) await fetchRefs(pending);
        else await pushRef(pending);
      } else if (line.startsWith("fetch ") || line.startsWith("push ")) {
        if (batch.length && batch[0]!.split(" ")[0] !== line.split(" ")[0])
          throw Error("Mixed Git request batch");
        batch.push(line);
      } else {
        if (batch.length) throw Error("Unfinished Git request batch");
        if (line === "capabilities")
          process.stdout.write("fetch\npush\noption\n\n");
        else if (line === "list" || line === "list for-push") await list();
        else if (
          /^option (progress|cloning) (true|false)$/.test(line) ||
          /^option verbosity [0-2]$/.test(line)
        )
          process.stdout.write("ok\n");
        else if (
          /^option (dry-run|force|cas|atomic|push-option|followtags)\b/.test(
            line,
          )
        )
          throw Error("Unsupported push option; no fallback");
        else if (line.startsWith("option "))
          process.stdout.write("unsupported\n");
        else
          throw Error(
            "Unsupported Git helper operation (no connect/exec fallback)",
          );
      }
    }
    if (overflow || batch.length)
      throw Error("Incomplete or oversized Git helper request");
  } finally {
    input.close();
  }
}
if (import.meta.main) {
  try {
    await runRemoteHelper();
  } catch (error) {
    const message =
      error instanceof Error &&
      [missingGit, missingChannel].includes(error.message)
        ? error.message
        : "Scoped Git operation refused; no raw transport fallback";
    process.stderr.write(message + "\n");
    process.exitCode = 1;
  }
}
