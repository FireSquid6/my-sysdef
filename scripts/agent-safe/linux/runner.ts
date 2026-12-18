import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";

export interface HostTools {
  python: string;
  bwrap: string;
  systemdRun: string;
  systemctl: string;
}
export interface LinuxLimits {
  cpu_quota_percent: number;
  memory_max: string;
  memory_swap_max: string;
  tasks_max: number;
}
export const DEFAULT_LINUX_LIMITS: LinuxLimits = {
  cpu_quota_percent: 200,
  memory_max: "4G",
  memory_swap_max: "0",
  tasks_max: 256,
};
export interface LinuxRun {
  grants: { path: string; mode: "ro" | "rw" }[];
  /** Complete, audited, already GC-rooted closure; never the whole store. */
  closure: string[];
  path: string[];
  argv: string[];
  cwd: string;
  /** Existing canonical mode-0700 host directory outside every grant. */
  state: string;
  limits: LinuxLimits;
  /** Only synthesized state/config (RO) and state/data (RW), never the whole state. */
  trustedState?: boolean;
  /** Trusted adapter allowlist, validated again by the host worker. No host env forwarding. */
  env?: Record<string, string>;
  /** Anonymous pipes to a trusted bootstrap; it MUST close them before starting the client. */
  relay?: boolean;
  /** Exact one-shot host-approved grants; these are accepted only via retained SCM_RIGHTS FDs. */
  approvedGrants?: { path: string; mode: "ro" | "rw"; recursive: boolean }[];
  approvalSession?: string;
}
export interface LinuxSession {
  unit: string;
  process: ChildProcessByStdio<Writable, Readable, Readable>;
  /** Cgroup readback passed, not an assertion that a client adapter is ready. */
  enforced: Promise<Record<string, string>>;
  bootstrap: Promise<{ pid: number; unit: string } | null>;
  providePins(ticket: { directory: string; token: string; session: string }): void;
  exited: Promise<number>;
  relayRequests: Readable;
  /** Resolves after the guest pipe drained each <=64KiB frame. */
  relayResponse(data: Uint8Array): Promise<void>;
  /** Backpressured PTY write, including partial-write/EAGAIN handling. */
  input(data: Uint8Array): Promise<void>;
  stop(): Promise<void>;
}

function command(binary: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let error = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { error += data; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(output.trim());
      else reject(Error(error || `${binary} failed: ${code}`));
    });
  });
}

function stateUnit(state: string): string {
  if (fs.realpathSync(state) !== state) throw Error("state must be canonical");
  const info = fs.lstatSync(state);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw Error("state must be a user-owned mode-0700 directory");
  }
  return `agent-safe-${createHash("sha256").update(state).digest("hex").slice(0, 32)}.service`;
}

/** Stop the previous scope before reusing this private session state, including after a crash. */
export async function stopLinuxSession(state: string, tools: HostTools): Promise<void> {
  const unit = stateUnit(state);
  const loaded = await command(tools.systemctl, [
    "--user", "show", unit, "--property=LoadState", "--value",
  ]);
  if (loaded !== "not-found") await command(tools.systemctl, ["--user", "stop", unit]);
}

/** Public launch always goes through systemd; no isolation-only or ulimit fallback. */
export async function runLinux(spec: LinuxRun, tools: HostTools): Promise<LinuxSession> {
  for (const binary of Object.values(tools)) {
    if (!path.isAbsolute(binary)) throw Error("host tool paths must be explicit absolute paths");
  }
  const limits = spec.limits;
  if (!Number.isSafeInteger(limits.cpu_quota_percent) || limits.cpu_quota_percent <= 0 ||
      !Number.isSafeInteger(limits.tasks_max) || limits.tasks_max <= 0 ||
      !/^[1-9][0-9]*[KMGT]?$/.test(limits.memory_max) ||
      !/^(0|[1-9][0-9]*[KMGT]?)$/.test(limits.memory_swap_max)) {
    throw Error("positive finite CPU/memory/tasks and finite nonnegative swap are required");
  }
  const unit = stateUnit(spec.state);
  await stopLinuxSession(spec.state, tools);
  const args = ["--user", "--quiet", "--wait", "--pipe", "--collect", `--unit=${unit}`,
    "--service-type=exec", "--property=KillMode=control-group", "--property=SendSIGKILL=yes",
    "--property=TimeoutStopSec=5s", "--property=Restart=no", "--property=NoNewPrivileges=yes",
    "--property=OOMPolicy=continue",
    `--property=CPUQuota=${limits.cpu_quota_percent}%`, "--property=CPUQuotaPeriodSec=100ms",
    `--property=MemoryMax=${limits.memory_max}`, `--property=MemorySwapMax=${limits.memory_swap_max}`,
    `--property=TasksMax=${limits.tasks_max}`, tools.python, path.join(import.meta.dir, "worker.py")];
  const child = spawn(tools.systemdRun, args, { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => { /* Exit/error below owns a closed lease pipe. */ });
  child.stdin.write(JSON.stringify({ ...spec, bwrap: tools.bwrap, unit }) + "\n");
  let resolveEnforced!: (value: Record<string, string>) => void;
  let rejectEnforced!: (error: Error) => void;
  const enforced = new Promise<Record<string, string>>((resolve, reject) => {
    resolveEnforced = resolve;
    rejectEnforced = reject;
  });
  // A caller may observe exit without separately awaiting the readback promise.
  void enforced.catch(() => {});
  let resolveBootstrap!: (value: { pid: number; unit: string } | null) => void;
  let rejectBootstrap!: (error: Error) => void;
  const bootstrap = new Promise<{ pid: number; unit: string } | null>((resolve, reject) => {
    resolveBootstrap = resolve;
    rejectBootstrap = reject;
  });
  if (!spec.approvedGrants?.length) resolveBootstrap(null);
  void bootstrap.catch(() => {});

  const relayRequests = new PassThrough();
  let diagnostics = "";
  let pending = "";
  let relayIdentity = 0;
  const writes = { input: Promise.resolve(), relayResponse: Promise.resolve() };
  const relayAcks = new Map<number, { resolve(): void; reject(error: Error): void }>();

  child.stderr.on("data", (data) => {
    pending += data;
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.startsWith("AGENT_SAFE_LIMITS ")) resolveEnforced(JSON.parse(line.slice(18)));
      else if (line.startsWith("AGENT_SAFE_BOOTSTRAP ")) resolveBootstrap(JSON.parse(line.slice(21)));
      else if (line.startsWith("AGENT_SAFE_RELAY_ACK ") || line.startsWith("AGENT_SAFE_INPUT_ACK ")) {
        const identity = Number(line.slice(21));
        relayAcks.get(identity)?.resolve();
        relayAcks.delete(identity);
      } else if (line.startsWith("AGENT_SAFE_RELAY ")) {
        if (!relayRequests.write(Buffer.from(line.slice(17), "base64"))) child.stderr.pause();
      } else diagnostics = (diagnostics + line + "\n").slice(-65536);
    }
  });
  relayRequests.on("drain", () => child.stderr.resume());
  const stop = async () => {
    child.stdin.end();
    await stopLinuxSession(spec.state, tools);
  };
  const interrupt = () => { void stop().catch((error) => { console.error(error); }); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  let closed = false;
  const exited = new Promise<number>((resolve, reject) => {
    child.on("error", (error) => {
      closed = true;
      rejectEnforced(error);
      rejectBootstrap(error);
      for (const ack of relayAcks.values()) ack.reject(error);
      relayAcks.clear();
      reject(error);
    });
    child.on("close", (code, signal) => {
      closed = true;
      const error = Error(diagnostics || `enforcement exited before readback (${signal ?? code})`);
      rejectEnforced(error);
      rejectBootstrap(error);
      for (const ack of relayAcks.values()) ack.reject(error);
      relayAcks.clear();
      resolve(code ?? 128);
    });
  }).finally(() => {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    child.stdin.end();
    relayRequests.end();
  });

  const sendFrames = (kind: keyof typeof writes, data: Uint8Array): Promise<void> => {
    writes[kind] = writes[kind].then(async () => {
      if (closed || child.stdin.destroyed || (kind === "relayResponse" && !spec.relay)) {
        throw Error("session transport is unavailable");
      }
      for (let offset = 0; offset < data.length; offset += 65536) {
        const identity = relayIdentity++;
        const acknowledged = new Promise<void>((resolve, reject) => {
          relayAcks.set(identity, { resolve, reject });
        });
        const frame = Buffer.from(data.subarray(offset, offset + 65536));
        child.stdin.write(JSON.stringify({
          [kind]: frame.toString("base64"), id: identity,
        }) + "\n");
        await acknowledged;
      }
    });
    void writes[kind].catch(() => {});
    return writes[kind];
  };

  return { unit, process: child, enforced, bootstrap, exited, relayRequests,
    providePins: (pins) => { child.stdin.write(JSON.stringify({ pins }) + "\n"); },
    relayResponse: (data) => sendFrames("relayResponse", data),
    input: (data) => sendFrames("input", data),
    stop };
}
