import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rmdir, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { NativeAuthTransactions, NativeInferenceBinding, NativeRefreshReceipt } from "../auth/native-forwarder.ts";

export interface AuthfsInput {
  client?: "pi" | "claude";
  authType?: "oauth" | "api_key";
  binary: string;
  sourceAuthPath: string;
  provider: "anthropic" | "openai-codex";
  stagingParent: string;
  tools: { systemdRun: string; systemctl: string };
}

export interface AuthfsHandle extends NativeAuthTransactions {
  readonly schema: 2;
  readonly receiptBound: true;
  readonly inferenceBound: true;
  readonly client: "pi" | "claude";
  readonly authType: "oauth" | "api_key";
  readonly provider: "anthropic" | "openai-codex";
  readonly identity: Readonly<{ device: number; inode: number; filesystemType: number }>;
  readonly source: string;
  readonly destination: string;
  readonly mode: "rw";
  /** Resolves on rejection or unexpected worker-channel loss; never contains request data. */
  readonly violation: Promise<void>;
  /** Stop and await the guest namespace before closing its filesystem. */
  close(): Promise<void>;
}

const handles = new WeakSet<object>();
const frameLimit = 1024 * 1024;
const authfsSchema = 2;

type Reply = { id: number; ok: boolean; result?: unknown };
type Pending = { resolve(value: unknown): void; reject(error: Error): void };

export function isAuthfsHandle(value: unknown): value is AuthfsHandle {
  return typeof value === "object" && value !== null && handles.has(value);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serviceEnvironment() {
  const runtime = `/run/user/${process.getuid!()}`;
  return { PATH: "/usr/bin", XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus` };
}

async function invoke(argv: string[]): Promise<string> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: serviceEnvironment() });
  const output = await new Response(child.stdout).text();
  if (await child.exited !== 0 || output.length > 16_384) throw new Error("Authfs service control failed");
  return output;
}

async function verifiedLimits(systemctl: string, unit: string): Promise<void> {
  const output = await invoke([systemctl, "--user", "show", unit,
    "--property=MemoryMax,MemorySwapMax,TasksMax,CPUQuotaPerSecUSec,ControlGroup"]);
  const properties = Object.fromEntries(output.trim().split("\n").map(line => line.split("=")));
  if (properties.MemoryMax !== "268435456" || properties.MemorySwapMax !== "0"
    || properties.TasksMax !== "16" || properties.CPUQuotaPerSecUSec !== "500ms"
    || !properties.ControlGroup?.startsWith("/user.slice/")) {
    throw new Error("Authfs independent resource limits were not applied");
  }
  const root = `/sys/fs/cgroup${properties.ControlGroup}`;
  const [cpu, memory, swap, tasks] = await Promise.all([
    readFile(join(root, "cpu.max"), "utf8"), readFile(join(root, "memory.max"), "utf8"),
    readFile(join(root, "memory.swap.max"), "utf8"), readFile(join(root, "pids.max"), "utf8"),
  ]);
  const [quota, period] = cpu.trim().split(/\s+/).map(Number);
  if (!Number.isSafeInteger(quota) || !Number.isSafeInteger(period) || quota! <= 0 || period! <= 0
    || quota! / period! > 0.5 || memory.trim() !== "268435456" || swap.trim() !== "0" || tasks.trim() !== "16") {
    throw new Error("Authfs kernel resource limits were not applied");
  }
}

function observeDaemon(
  stream: ReadableStream<Uint8Array>, expected: { client: string; provider: string; authType: string },
  isClosing: () => boolean, onReply: (reply: Reply) => void, rejectPending: (error: Error) => void,
) {
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  let violationResolve!: () => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const violation = new Promise<void>(resolve => { violationResolve = resolve; });
  function fail() {
    const error = new Error("Authfs protocol/capability check failed");
    readyReject(error);
    rejectPending(error);
    if (!isClosing()) violationResolve();
  }
  const finished = (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let initialized = false;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (Buffer.byteLength(line) > frameLimit) throw new Error("Control frame limit");
          if (initialized && line === "AUTHFS_VIOLATION") { violationResolve(); continue; }
          const record: unknown = JSON.parse(line);
          if (!object(record)) throw new Error("Invalid control record");
          if (!initialized) {
            if (Object.keys(record).sort().join() !== "authType,client,inferenceBound,provider,receiptBound,schema,type"
              || record.type !== "ready" || record.schema !== authfsSchema || record.receiptBound !== true
              || record.inferenceBound !== true || record.client !== expected.client || record.provider !== expected.provider
              || record.authType !== expected.authType) throw new Error("Unsupported authfs capability");
            initialized = true;
            readyResolve();
          } else {
            const fields = Object.keys(record).sort().join();
            if (!Number.isSafeInteger(record.id) || Number(record.id) <= 0 || Number(record.id) >= 2 ** 31
              || typeof record.ok !== "boolean" || fields !== (record.ok ? "id,ok,result" : "id,ok")) {
              throw new Error("Invalid control reply");
            }
            onReply(record as Reply);
          }
        }
        if (Buffer.byteLength(buffer) > frameLimit) throw new Error("Control frame limit");
      }
      if (!initialized || buffer) throw new Error("Control channel ended early");
      rejectPending(new Error("Authfs control channel closed"));
      if (!isClosing()) violationResolve();
    } catch { fail(); }
    finally { reader.releaseLock(); }
  })();
  return { ready, violation, finished, fail };
}

/** Host-only: input is trusted immutable resolver/native-plan output, never guest policy. */
export async function startAuthfs(input: AuthfsInput): Promise<AuthfsHandle> {
  input = { ...input, tools: { ...input.tools } };
  const client = input.client ?? "pi";
  const authType = input.authType ?? "oauth";
  if (!["oauth", "api_key"].includes(authType)
    || (authType === "api_key" && (client !== "pi" || input.provider !== "anthropic"))) {
    throw new Error("Unsupported native auth type");
  }
  const filename = client === "claude" ? ".credentials.json" : "auth.json";
  let destination = dirname(input.sourceAuthPath);
  if (!["pi", "claude"].includes(client) || !isAbsolute(input.sourceAuthPath)
    || basename(input.sourceAuthPath) !== filename || await realpath(input.sourceAuthPath) !== input.sourceAuthPath
    || !["anthropic", "openai-codex"].includes(input.provider)) throw new Error("Unsupported canonical auth source");
  if (client === "claude") {
    if (basename(destination) !== "credentials" || input.provider !== "anthropic") throw new Error("Dedicated Claude auth base required");
    destination = dirname(destination);
  }
  for (const executable of [input.binary, input.tools.systemdRun, input.tools.systemctl]) {
    if (!executable.startsWith("/nix/store/") || !isAbsolute(executable)) throw new Error("Pinned host tools required");
  }
  const info = await lstat(input.stagingParent);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077)
    || await realpath(input.stagingParent) !== input.stagingParent) throw new Error("Private canonical staging parent required");
  const directory = await mkdtemp(join(input.stagingParent, "authfs-"));
  const mount = join(directory, "view");
  await mkdir(mount, { mode: 0o700 });
  const unit = `agent-safe-authfs-${randomUUID()}.service`;
  let stopped = false;
  let stopping = false;
  let handle: AuthfsHandle | undefined;
  let closing: Promise<void> | undefined;
  let sequence = 0;
  let writes = Promise.resolve();
  const pending = new Map<number, Pending>();
  const child = Bun.spawn([
    input.tools.systemdRun, "--user", "--quiet", "--pipe", "--wait", "--collect", "--service-type=exec", `--unit=${unit}`,
    "--property=CPUQuota=50%", "--property=MemoryMax=256M", "--property=MemorySwapMax=0", "--property=TasksMax=16",
    "--property=RuntimeMaxSec=86400", "--property=LimitCORE=0",
    "--property=UnsetEnvironment=BASH_ENV ENV LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT PYTHONPATH PYTHONHOME",
    input.binary, ...(client === "claude" ? ["--claude"] : authType === "api_key" ? ["--literal-key"] : []),
    input.sourceAuthPath, input.provider, mount,
  ], { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: serviceEnvironment() });
  function rejectPending(error: Error) {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  const observer = observeDaemon(child.stdout, { client, provider: input.provider, authType }, () => stopping, reply => {
    const request = pending.get(reply.id);
    if (!request) throw new Error("Unknown control reply");
    pending.delete(reply.id);
    if (reply.ok) request.resolve(reply.result);
    else request.reject(new Error("Native auth control request refused"));
  }, rejectPending);
  function request(operation: string, args: Record<string, unknown>): Promise<unknown> {
    if (stopping || stopped || child.exitCode !== null) return Promise.reject(new Error("Authfs view is not live"));
    if (pending.size >= 4 || sequence >= 2 ** 31 - 1) return Promise.reject(new Error("Authfs control capacity reached"));
    const id = ++sequence;
    const packet = Buffer.from(JSON.stringify({ id, op: operation, args }) + "\n");
    if (packet.length > frameLimit) return Promise.reject(new Error("Authfs control frame limit"));
    const response = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
    writes = writes.then(async () => {
      if (!pending.has(id) || stopping) return;
      child.stdin.write(packet);
      await child.stdin.flush();
    }).catch(() => observer.fail());
    return response;
  }
  async function getInferenceBinding(): Promise<NativeInferenceBinding> {
    const result = await request("getInferenceBinding", {});
    if (!object(result) || !object(result.headers)
      || Object.keys(result).some(key => key !== "headers" && key !== "scopes")) throw new Error("Invalid native binding");
    const expected = authType === "api_key" ? ["x-api-key"] : input.provider === "openai-codex"
      ? ["authorization", "chatgpt-account-id"] : ["authorization"];
    if (Object.keys(result.headers).sort().join() !== [...expected].sort().join()) throw new Error("Invalid native binding");
    const headers: Record<string, string> = {};
    for (const name of expected) {
      const value = result.headers[name];
      if (typeof value !== "string" || !value || Buffer.byteLength(value) > 65543) throw new Error("Invalid native binding");
      headers[name] = value;
    }
    if (authType === "oauth" && !headers.authorization?.startsWith("Bearer ")) throw new Error("Invalid native binding");
    if (client === "claude") {
      if (!Array.isArray(result.scopes) || result.scopes.length > 32 || !result.scopes.length
        || result.scopes.some(scope => typeof scope !== "string" || !scope || scope.length > 128)) {
        throw new Error("Invalid native scopes");
      }
      return { headers, scopes: result.scopes as string[] };
    }
    if (Object.hasOwn(result, "scopes")) throw new Error("Invalid native binding");
    return { headers };
  }
  async function beginRefresh(oldRefreshSha256: string, requestedScope?: string): Promise<string> {
    if (authType !== "oauth") throw new Error("Literal native key is read-only");
    const result = await request("beginRefresh", { oldRefreshSha256, ...(requestedScope === undefined ? {} : { requestedScope }) });
    if (typeof result !== "string" || !/^[a-f0-9]{64}$/.test(result)) throw new Error("Invalid refresh transaction");
    return result;
  }
  async function commitReceipt(nonce: string, tokens: NativeRefreshReceipt): Promise<void> {
    await request("commitReceipt", { nonce, tokens });
  }
  async function cancelReceipt(nonce: string): Promise<void> {
    if (!stopping && !stopped) await request("cancelReceipt", { nonce });
  }
  async function shutdown(): Promise<void> {
    if (stopped) return;
    if (handle) handles.delete(handle);
    rejectPending(new Error("Authfs view is closing"));
    if (child.exitCode === null) {
      try { await invoke([input.tools.systemctl, "--user", "stop", unit]); }
      catch (error) {
        const state = await invoke([input.tools.systemctl, "--user", "show", unit, "--property=ActiveState", "--value"]);
        if (!["inactive", "failed"].includes(state.trim())) throw error;
      }
    }
    await child.exited;
    child.stdin.end();
    await observer.finished;
    const unmount = Bun.spawn(["/usr/bin/fusermount3", "-u", mount], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { PATH: "/usr/bin" },
    });
    await unmount.exited;
    await rmdir(mount);
    await rmdir(directory);
    stopped = true;
  }
  function close(): Promise<void> {
    stopping = true;
    if (!closing) closing = shutdown().catch(error => { closing = undefined; throw error; });
    return closing;
  }
  try {
    await observer.ready;
    await verifiedLimits(input.tools.systemctl, unit);
    const [mounted, filesystem] = await Promise.all([lstat(mount), statfs(mount)]);
    if (!mounted.isDirectory() || filesystem.type !== 0x65735546
      || !Number.isSafeInteger(mounted.dev) || !Number.isSafeInteger(mounted.ino)) {
      throw new Error("Authfs mount identity was not established");
    }
    handle = Object.freeze({ schema: 2, receiptBound: true, inferenceBound: true, client, authType,
      provider: input.provider, violation: observer.violation,
      identity: Object.freeze({ device: mounted.dev, inode: mounted.ino, filesystemType: filesystem.type }),
      source: mount, destination, mode: "rw", beginRefresh, commitReceipt, cancelReceipt, getInferenceBinding, close });
    handles.add(handle);
    return handle;
  } catch (error) {
    await close();
    throw error;
  }
}
