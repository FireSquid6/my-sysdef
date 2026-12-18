import path from "node:path";
import { randomUUID } from "node:crypto";
import { DescriptorPins, type Pin } from "./descriptors";
import { terminalSafe } from "./display";
export { terminalSafe } from "./display";

export type Status =
  | "pending"
  | "denied"
  | "unavailable"
  | "expired"
  | "approved-one-time-read"
  | "approved-session-grant-pending-restart";
export interface Grant {
  path: string;
  mode: "ro" | "rw";
  recursive: boolean;
}
export interface Request extends Grant {
  session: string;
  nonce: string;
  duration: "once" | "session";
  reason: string;
}
export interface Options {
  session: string;
  client: string;
  project: string;
  cwd: string;
  home: string;
  baseline: readonly Grant[];
  python: string;
  now: () => number;
  ttlMs?: number;
  capacity?: number;
  perMinute?: number;
  protectedPaths?: readonly string[];
}
interface Entry {
  id: string;
  request: Request;
  status: Status;
  expires: number;
  pin?: Pin;
  prepared: boolean;
  content?: string;
  settle?: () => void;
}
const overlaps = (left: string, right: string) =>
  left === right ||
  left.startsWith(right + "/") ||
  right.startsWith(left + "/");
const control = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** Call ONLY in the trusted host supervisor. Never serialize/expose `host` to the request transport. */
export function createApprovalSession(options: Options) {
  const { session, client, project, cwd, home, now } = options;
  if (
    ![session, client, project].every(
      (value) =>
        typeof value === "string" && value.length > 0 && value.length <= 256,
    ) ||
    !path.isAbsolute(cwd) ||
    !path.isAbsolute(home)
  )
    throw Error("Invalid host session");
  const ttl = options.ttlMs ?? 120_000;
  const capacity = options.capacity ?? 128;
  const perMinute = options.perMinute ?? 12;
  if (
    ![ttl, capacity, perMinute].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    ttl > 600_000 ||
    capacity > 1024 ||
    perMinute > 128
  )
    throw Error("Invalid bounds");
  const baseline = options.baseline.map((grant) => Object.freeze({ ...grant }));
  const protectedPaths = [
    "/nix",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/var",
    ...[
      ".config",
      ".ssh",
      ".gnupg",
      ".aws",
      ".azure",
      ".kube",
      ".docker",
      ".pi",
      ".claude",
      ".claude.json",
      ".opencode",
      ".gitconfig",
      ".git-credentials",
      ".netrc",
      ".npmrc",
      ".pypirc",
      ".bashrc",
      ".bash_profile",
      ".profile",
      ".zshrc",
      ".zprofile",
      ".cache",
      ".local/bin",
      ".local/state/agent-safe",
      ".local/share/agent-safe",
      ".local/share/opencode",
    ].map((entry) => path.join(home, entry)),
    ...(options.protectedPaths ?? []),
  ];
  const pins = new DescriptorPins(options.python, () => {
    for (const entry of entries.values()) {
      if (entry.status === "pending") record(entry, "unavailable");
      entry.content = undefined;
    }
    closed = true;
  });
  const entries = new Map<string, Entry>();
  const nonces = new Map<string, Entry>();
  const logs: { id: string; status: Status; at: number }[] = [];
  let attempts: number[] = [];
  let closed = false;
  let busy = false;
  const bootstrapTickets = new Set<string>();
  const record = (entry: Entry, status: Status) => {
    entry.status = status;
    logs.push({ id: entry.id, status, at: now() });
    if (logs.length > capacity) logs.shift();
    if (status !== "pending") {
      entry.settle?.();
      entry.settle = undefined;
    }
  };
  const release = (entry: Entry) => {
    if (entry.pin) void pins.release(entry.pin).catch(() => pins.close());
    entry.pin = undefined;
  };
  const lookup = (binding: { session: string; id: string }) => {
    if (closed || binding.session !== session) return;
    const entry = entries.get(binding.id);
    if (entry?.status === "pending" && now() >= entry.expires) {
      record(entry, "expired");
      release(entry);
    }
    return entry;
  };
  const reply = (entry?: Entry) => ({
    id: entry?.id,
    status: entry?.status ?? ("unavailable" as Status),
  });
  const ambiguous = (target: string) =>
    baseline.some((grant) => overlaps(target, grant.path)) ||
    [...entries.values()].some(
      (entry) =>
        entry.status === "approved-session-grant-pending-restart" &&
        overlaps(target, entry.request.path),
    );

  const request = Object.freeze({
    submit(input: unknown): { id?: string; status: Status } {
      if (closed || !input || typeof input !== "object" || Array.isArray(input))
        return { status: "denied" };
      const supplied = input as Request;
      if (
        Object.keys(supplied).sort().join(",") !==
          "duration,mode,nonce,path,reason,recursive,session" ||
        supplied.session !== session ||
        typeof supplied.nonce !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(supplied.nonce) ||
        typeof supplied.path !== "string" ||
        supplied.path.length === 0 ||
        supplied.path.length > 4096 ||
        control.test(supplied.path) ||
        typeof supplied.reason !== "string" ||
        supplied.reason.length > 512 ||
        !["ro", "rw"].includes(supplied.mode) ||
        typeof supplied.recursive !== "boolean" ||
        !["once", "session"].includes(supplied.duration) ||
        (supplied.duration === "once" &&
          (supplied.recursive || supplied.mode !== "ro"))
      )
        return { status: "denied" };
      const normalized = {
        ...supplied,
        path: path.resolve(cwd, supplied.path),
      };
      const previous = nonces.get(supplied.nonce);
      if (previous) {
        lookup({ session, id: previous.id });
        const equal = (Object.keys(normalized) as (keyof Request)[]).every(
          (key) => normalized[key] === previous.request[key],
        );
        return equal ? reply(previous) : { status: "denied" };
      }
      attempts = attempts.filter((stamp) => now() - stamp < 60_000);
      if (entries.size >= capacity || attempts.length >= perMinute)
        return { status: "denied" };
      attempts.push(now());
      if (
        ["/", home, "/tmp", "/home"].includes(normalized.path) ||
        protectedPaths.some((target) => overlaps(normalized.path, target)) ||
        normalized.path
          .split("/")
          .some((part) =>
            [
              ".ssh",
              ".gnupg",
              ".aws",
              ".config",
              ".git-credentials",
              ".netrc",
            ].includes(part),
          ) ||
        ambiguous(normalized.path)
      )
        return { status: "denied" };
      const entry: Entry = {
        id: randomUUID(),
        request: normalized,
        status: "pending",
        expires: now() + ttl,
        prepared: false,
      };
      entries.set(entry.id, entry);
      nonces.set(supplied.nonce, entry);
      record(entry, "pending");
      return reply(entry);
    },
    status(binding: { session: string; id: string }) {
      return reply(lookup(binding));
    },
    wait(binding: {
      session: string;
      id: string;
    }): Promise<{ id?: string; status: Status; content?: string }> {
      const entry = lookup(binding);
      if (!entry || entry.status !== "pending")
        return Promise.resolve(request.take(binding));
      if (entry.settle) return Promise.resolve({ status: "unavailable" });
      return new Promise((resolve) => {
        entry.settle = () => resolve(request.take(binding));
      });
    },
    take(binding: { session: string; id: string }) {
      const entry = lookup(binding);
      const content = entry?.content;
      if (entry) entry.content = undefined;
      return { ...reply(entry), ...(content === undefined ? {} : { content }) };
    },
  });

  const host = Object.freeze({
    pending() {
      for (const entry of entries.values()) lookup({ session, id: entry.id });
      return [...entries.values()]
        .filter((entry) => entry.status === "pending")
        .map((entry) => ({ session, id: entry.id }));
    },
    tick() {
      for (const entry of entries.values()) lookup({ session, id: entry.id });
    },
    async prepare(binding: { session: string; id: string }) {
      const entry = lookup(binding);
      if (!entry || entry.status !== "pending" || busy) return;
      busy = true;
      try {
        if (!entry.prepared) {
          entry.prepared = true;
          try {
            entry.pin = await pins.pin(
              entry.request.path,
              entry.request.recursive,
            );
          } catch {
            /* Host may still explicitly deny or approve an unavailable target. */
          }
        }
        if (lookup(binding)?.status !== "pending") {
          release(entry);
          return;
        }
        return Object.fromEntries(
          Object.entries({
            id: entry.id,
            client,
            session,
            project,
            target: entry.request.path,
            kind: entry.request.recursive
              ? "recursive directory"
              : "exact regular file",
            mode: entry.request.mode,
            duration:
              entry.request.duration === "once"
                ? "one read"
                : "this session; restart required",
            reason: entry.request.reason,
            warning:
              "Approved content may reach the model. Writes/deletions in RW grants persist on the host.",
            targetAvailable: entry.pin ? "yes" : "unavailable",
          }).map(([key, value]) => [key, terminalSafe(value)]),
        );
      } finally {
        busy = false;
      }
    },
    async decide(binding: { session: string; id: string }, approve: boolean) {
      const entry = lookup(binding);
      if (entry?.status === "expired") return reply(entry);
      if (!entry || entry.status !== "pending" || busy)
        return { status: "unavailable" as Status };
      if (!approve) {
        record(entry, "denied");
        release(entry);
        return reply(entry);
      }
      if (!entry.prepared || !entry.pin) {
        record(entry, "unavailable");
        return reply(entry);
      }
      busy = true;
      try {
        if (ambiguous(entry.request.path)) throw Error("Overlap");
        if (entry.request.duration === "once") {
          const content = await pins.read(entry.pin);
          entry.pin = undefined;
          if (lookup(binding)?.status !== "pending") return reply(entry);
          entry.content = content;
          record(entry, "approved-one-time-read");
        } else {
          await pins.verify(entry.pin);
          if (lookup(binding)?.status !== "pending") return reply(entry);
          record(entry, "approved-session-grant-pending-restart");
        }
      } catch {
        if (entry.status === "pending") record(entry, "unavailable");
        release(entry);
      } finally {
        busy = false;
      }
      return reply(entry);
    },
    async restartPlan() {
      if (closed || busy) throw Error("Approval channel unavailable");
      busy = true;
      try {
        const approved = [...entries.values()].filter(
          (entry) => entry.status === "approved-session-grant-pending-restart",
        );
        for (const entry of approved) await pins.verify(entry.pin!);
        return {
          session,
          baseline: baseline.map((grant) => ({ ...grant })),
          requests: approved.map((entry) => ({
            id: entry.id,
            path: entry.request.path,
            mode: entry.request.mode,
            recursive: entry.request.recursive,
          })),
          grants: approved.map((entry) => ({
            path: entry.request.path,
            mode: entry.request.mode,
            recursive: entry.request.recursive,
          })),
        };
      } finally {
        busy = false;
      }
    },
    transferGrants(parameters: {
      directory: string;
      workerPid: number;
      token: string;
      requestIds: readonly string[];
    }) {
      if (
        closed ||
        busy ||
        !/^[0-9a-f]{64}$/.test(parameters.token) ||
        !Number.isSafeInteger(parameters.workerPid) ||
        parameters.workerPid <= 0 ||
        bootstrapTickets.has(parameters.token) ||
        bootstrapTickets.size >= capacity
      )
        throw Error("Bootstrap unavailable");
      const approved = [...entries.values()].filter(
        (entry) => entry.status === "approved-session-grant-pending-restart",
      );
      if (!approved.length || approved.length > 128)
        throw Error("Bootstrap grant bounds");
      if (
        !Array.isArray(parameters.requestIds) ||
        parameters.requestIds.length !== approved.length ||
        approved.some(
          (entry, index) => entry.id !== parameters.requestIds[index],
        )
      )
        throw Error("Approved request snapshot changed");
      bootstrapTickets.add(parameters.token);
      busy = true;
      const transfer = pins.bootstrap({
        directory: parameters.directory,
        workerPid: parameters.workerPid,
        session,
        ticket: parameters.token,
        grants: approved.map((entry) => ({
          token: entry.pin!.token,
          path: entry.request.path,
          mode: entry.request.mode,
          recursive: entry.request.recursive,
        })),
      });
      const complete = transfer.complete
        .catch(async (error) => {
          await pins.close();
          throw error;
        })
        .finally(() => {
          busy = false;
        });
      return { ready: transfer.ready, complete };
    },
    audit() {
      return logs.map((entry) => ({ ...entry }));
    },
    close() {
      closed = true;
      for (const entry of entries.values()) {
        if (entry.status === "pending") record(entry, "denied");
        entry.content = undefined;
      }
      return pins.close();
    },
  });
  return { request, host };
}
