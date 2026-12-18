import fs from "node:fs";
import {
  hardenBootstrapProcess,
  runNativeThroughRelay,
} from "../auth/bootstrap";
import { versionGate, type Client } from "../adapters";
import type { ModelPolicy } from "../auth/transport";
import { startGithubRelayFd } from "../github/relay";

hardenBootstrapProcess();

// This entry must be bundled and packaged immutably; never execute checkout sources in the guest.
const launch = JSON.parse(
  fs.readFileSync("/agent-safe/config/launch.json", "utf8"),
) as {
  client: Client;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  key: string;
  cert: string;
  policy: ModelPolicy;
  access?: { session: string };
  github?: { session: string; repository: string; gitBinary: string | null };
};
const descriptorNames = [
  "AGENT_SAFE_RELAY_READ_FD",
  "AGENT_SAFE_RELAY_WRITE_FD",
  ...(launch.access
    ? ["AGENT_SAFE_ACCESS_READ_FD", "AGENT_SAFE_ACCESS_WRITE_FD"]
    : []),
  ...(launch.github
    ? ["AGENT_SAFE_GITHUB_READ_FD", "AGENT_SAFE_GITHUB_WRITE_FD"]
    : []),
];
const pipes = descriptorNames.map((name) => {
  const fd = Number(process.env[name]);
  if (!Number.isSafeInteger(fd) || fd < 3)
    throw Error("Missing anonymous operation descriptor");
  const identity = fs.readlinkSync(`/proc/self/fd/${fd}`);
  if (!identity.startsWith("pipe:["))
    throw Error(`Operation descriptor ${name} is not an anonymous pipe`);
  return { fd, identity };
});
if (
  new Set(pipes.map((pipe) => pipe.fd)).size !== pipes.length ||
  new Set(pipes.map((pipe) => pipe.identity)).size !== pipes.length
)
  throw Error("Operation descriptors must be independent anonymous pipes");
const capture = fs.mkdtempSync("/tmp/agent-safe-version-");
const stdout = fs.openSync(`${capture}/stdout`, "wx", 0o600);
const stderr = fs.openSync(`${capture}/stderr`, "wx", 0o600);
try {
  // Capture version output without consuming or replacing the operation pipes.
  const version = Bun.spawn([launch.argv[0]!, "--version"], {
    env: launch.env,
    cwd: launch.cwd,
    stdin: "ignore",
    stdout,
    stderr,
  });
  const status = await version.exited;
  if (status !== 0)
    throw Error(
      `Native version probe failed: ${fs.readFileSync(`${capture}/stderr`, "utf8")}`,
    );
  versionGate(launch.client, fs.readFileSync(`${capture}/stdout`, "utf8"));
} finally {
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  fs.rmSync(capture, { recursive: true });
}
for (const pipe of pipes) {
  if (fs.readlinkSync(`/proc/self/fd/${pipe.fd}`) !== pipe.identity)
    throw Error("Native version probe replaced an operation descriptor");
}
let github: Awaited<ReturnType<typeof startGithubRelayFd>> | undefined;
let code = 1;
try {
  if (launch.github) {
    github = await startGithubRelayFd({
      session: launch.github.session,
      readFd: Number(process.env.AGENT_SAFE_GITHUB_READ_FD),
      writeFd: Number(process.env.AGENT_SAFE_GITHUB_WRITE_FD),
    });
    launch.env = {
      ...launch.env,
      AGENT_SAFE_REQUEST_PORT: String(github.port),
      AGENT_SAFE_SESSION: launch.github.session,
      AGENT_SAFE_REPOSITORY: launch.github.repository,
      ...(launch.github.gitBinary
        ? { AGENT_SAFE_GIT_BIN: launch.github.gitBinary }
        : {}),
    };
  }
  code = await runNativeThroughRelay({
    ...launch,
    caPath: "/agent-safe/config/ca.pem",
    readFd: Number(process.env.AGENT_SAFE_RELAY_READ_FD),
    writeFd: Number(process.env.AGENT_SAFE_RELAY_WRITE_FD),
    access: launch.access
      ? {
          session: launch.access.session,
          readFd: Number(process.env.AGENT_SAFE_ACCESS_READ_FD),
          writeFd: Number(process.env.AGENT_SAFE_ACCESS_WRITE_FD),
        }
      : undefined,
  });
} catch {
  console.error("Native relay bootstrap failed");
}
try {
  await github?.close();
} catch {
  console.error("Native GitHub relay cleanup failed");
  code = 1;
}
// This dedicated bootstrap completed teardown; the backend owns whole-scope cleanup.
process.exit(code);
