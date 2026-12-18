import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { terminalSafe } from "./index";

export type Duration = "once" | "session" | "directory";
export type DirectoryCapability =
  | "read"
  | "workspace_branch_push"
  | "issues"
  | "pull_requests"
  | "actions_view";
export interface CapabilityRequest {
  session: string;
  account: string;
  repository: string;
  group: string;
  exact: string;
  durations: readonly Duration[];
  capability: DirectoryCapability | null;
  reason: string;
}
export interface DirectoryGrant {
  root: string;
  repository: string;
  capabilities: readonly DirectoryCapability[];
}
export interface Persistence {
  preview(): Promise<unknown>;
  commit(
    preview: unknown,
    grant: {
      root: string;
      repository: string;
      capability: DirectoryCapability;
    },
  ): Promise<void>;
  revoke(preview: unknown, id: string): Promise<void>;
}
interface Pending {
  id: string;
  request: CapabilityRequest;
  key: string;
  expires: number;
  status: "pending" | "denied" | "expired" | "unavailable" | "approved";
  prepared: boolean;
  preview?: unknown;
  resolve(value: boolean): void;
  promise: Promise<boolean>;
  signal?: AbortSignal;
  onAbort?: () => void;
}
export const directoryGrantId = (
  root: string,
  repository: string,
  capability: string,
) =>
  createHash("sha256")
    .update(`${root}\0${repository.toLowerCase()}\0${capability}`)
    .digest("hex");
const capabilities: readonly string[] = [
  "read",
  "workspace_branch_push",
  "issues",
  "pull_requests",
  "actions_view",
];

/** Host broker capability, NEVER a verb on the sandbox filesystem request channel. */
export function createCapabilityAuthority(options: {
  session: string;
  account: string;
  client: string;
  project: string;
  root: string;
  now(): number;
  directoryGrants: readonly DirectoryGrant[];
  persistence?: Persistence;
  ttlMs?: number;
  capacity?: number;
  perMinute?: number;
}) {
  const { session, account, root, now } = options;
  const ttl = options.ttlMs ?? 120_000;
  const capacity = options.capacity ?? 128;
  const perMinute = options.perMinute ?? 12;
  if (
    !session ||
    !account ||
    !path.isAbsolute(root) ||
    path.normalize(root) !== root ||
    ![ttl, capacity, perMinute].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    ttl > 600_000 ||
    capacity > 1024 ||
    perMinute > 128
  )
    throw Error("Invalid authority bounds");
  const pending = new Map<string, Pending>();
  const grants = new Map<
    string,
    {
      duration: "session" | "directory";
      key?: string;
      root: string;
      repository: string;
      capability?: DirectoryCapability;
    }
  >();
  for (const grant of options.directoryGrants) {
    if (grant.root !== root) continue;
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(grant.repository) ||
      !grant.capabilities.length
    )
      throw Error("Invalid directory snapshot");
    for (const capability of grant.capabilities) {
      if (!capabilities.includes(capability))
        throw Error("Invalid directory capability");
      const id = directoryGrantId(root, grant.repository, capability);
      grants.set(id, {
        duration: "directory",
        root,
        repository: grant.repository.toLowerCase(),
        capability,
      });
    }
  }
  if (grants.size > capacity) throw Error("Directory snapshot capacity");
  let closed = false;
  let busy = false;
  let attempts: number[] = [];
  const audit: { id: string; status: string; at: number }[] = [];
  const finish = (
    entry: Pending,
    status: Pending["status"],
    allowed = false,
  ) => {
    if (entry.status !== "pending") return;
    if (entry.onAbort)
      entry.signal?.removeEventListener("abort", entry.onAbort);
    entry.status = status;
    entry.resolve(allowed);
    audit.push({ id: entry.id, status, at: now() });
    if (audit.length > capacity) audit.shift();
  };
  const tick = () => {
    for (const entry of pending.values())
      if (entry.status === "pending" && now() >= entry.expires)
        finish(entry, "expired");
  };
  const durations = (request: CapabilityRequest) =>
    request.group === "default_branch_update"
      ? ["once"]
      : request.durations.filter(
          (duration) =>
            duration !== "directory" ||
            (request.capability !== null &&
              request.group !== "workflow_definition_push"),
        );
  const authority = Object.freeze({
    async authorize(
      input: CapabilityRequest,
      signal?: AbortSignal,
    ): Promise<boolean> {
      tick();
      if (
        closed ||
        signal?.aborted ||
        input.session !== session ||
        input.account !== account ||
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
        typeof input.exact !== "string" ||
        input.exact.length > 8192 ||
        !input.exact ||
        typeof input.reason !== "string" ||
        input.reason.length > 512 ||
        ![
          "public_read",
          "workspace_read",
          "workspace_branch_push",
          "issues",
          "pull_requests",
          "actions_view",
          "workflow_definition_push",
          "default_branch_update",
          "other_private_read",
          "other_repo_write",
        ].includes(input.group) ||
        !Array.isArray(input.durations) ||
        !input.durations.length ||
        input.durations.some(
          (duration) => !["once", "session", "directory"].includes(duration),
        ) ||
        (input.capability !== null && !capabilities.includes(input.capability))
      )
        return false;
      const expectedCapability: Record<string, DirectoryCapability | null> = {
        public_read: "read",
        workspace_read: "read",
        other_private_read: "read",
        workspace_branch_push: "workspace_branch_push",
        issues: "issues",
        pull_requests: "pull_requests",
        actions_view: "actions_view",
        workflow_definition_push: null,
        default_branch_update: null,
      };
      if (
        input.group !== "other_repo_write" &&
        input.capability !== expectedCapability[input.group]
      )
        return false;
      const request = structuredClone(input);
      request.repository = request.repository.toLowerCase();
      const key = JSON.stringify([
        session,
        account,
        request.repository,
        request.group,
        request.exact,
      ]);
      if (request.group !== "default_branch_update") {
        if (
          [...grants.values()].some(
            (grant) => grant.duration === "session" && grant.key === key,
          )
        )
          return true;
        if (
          request.capability &&
          request.group !== "workflow_definition_push" &&
          grants.has(
            directoryGrantId(root, request.repository, request.capability),
          )
        )
          return true;
      }
      const duplicate = [...pending.values()].find(
        (entry) => entry.key === key && entry.status === "pending",
      );
      if (duplicate)
        return duplicate.signal === signal ? duplicate.promise : false;
      attempts = attempts.filter((stamp) => now() - stamp < 60_000);
      if (
        pending.size >= capacity ||
        attempts.length >= perMinute ||
        grants.size >= capacity
      )
        return false;
      attempts.push(now());
      let resolve!: (value: boolean) => void;
      const promise = new Promise<boolean>((settle) => {
        resolve = settle;
      });
      const entry: Pending = {
        id: randomUUID(),
        request,
        key,
        expires: now() + ttl,
        status: "pending",
        prepared: false,
        resolve,
        promise,
        signal,
      };
      entry.onAbort = () => finish(entry, "denied");
      pending.set(entry.id, entry);
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      return promise;
    },
    async list(binding: string) {
      if (closed || binding !== session) return [];
      return [...grants.entries()].map(([id, grant]) => ({
        id,
        duration: grant.duration,
        root: grant.root,
        repository: grant.repository,
        capability: grant.capability,
      }));
    },
    async revoke(binding: string, id: string) {
      if (closed || binding !== session || busy)
        throw Error("Revocation unavailable");
      const grant = grants.get(id);
      if (!grant) throw Error("Unknown grant");
      busy = true;
      try {
        if (grant.duration === "directory") {
          if (!options.persistence) throw Error("Persistence unavailable");
          const preview = await options.persistence.preview();
          await options.persistence.revoke(preview, id);
        }
        grants.delete(id);
      } finally {
        busy = false;
      }
    },
  });
  const host = Object.freeze({
    pending() {
      tick();
      return [...pending.values()]
        .filter((entry) => entry.status === "pending")
        .map((entry) => ({ id: entry.id, session }));
    },
    async prepare(binding: { session: string; id: string }) {
      tick();
      const entry = pending.get(binding.id);
      if (
        closed ||
        busy ||
        binding.session !== session ||
        entry?.status !== "pending"
      )
        return;
      busy = true;
      try {
        if (
          durations(entry.request).includes("directory") &&
          options.persistence
        )
          entry.preview = await options.persistence.preview();
        tick();
        if (closed || entry.status !== "pending") return;
        entry.prepared = true;
        return {
          id: entry.id,
          session: terminalSafe(session),
          client: terminalSafe(options.client),
          project: terminalSafe(options.project),
          root: terminalSafe(root),
          account: terminalSafe(account),
          repository: terminalSafe(entry.request.repository),
          exact: terminalSafe(entry.request.exact),
          capability: entry.request.capability,
          durations: durations(entry.request).filter(
            (duration) =>
              duration !== "directory" || entry.preview !== undefined,
          ),
          reason: terminalSafe(entry.request.reason),
          warning:
            "Approved results may reach the model. Directory approvals persist for this exact root/repository/capability.",
        };
      } catch {
        finish(entry, "unavailable");
        return;
      } finally {
        busy = false;
      }
    },
    async decide(
      binding: { session: string; id: string },
      duration: Duration | "deny",
    ) {
      tick();
      const entry = pending.get(binding.id);
      if (
        closed ||
        busy ||
        binding.session !== session ||
        entry?.status !== "pending"
      )
        return false;
      if (duration === "deny") {
        finish(entry, "denied");
        return false;
      }
      if (!entry.prepared || !durations(entry.request).includes(duration)) {
        finish(entry, "denied");
        return false;
      }
      busy = true;
      try {
        if (duration === "directory") {
          if (
            entry.preview === undefined ||
            !options.persistence ||
            !entry.request.capability
          )
            throw Error("Persistence unavailable");
          await options.persistence.commit(entry.preview, {
            root,
            repository: entry.request.repository,
            capability: entry.request.capability,
          });
          // Explicitly approved persistence may finish after expiry, but never authorize this operation then.
          if (
            !closed &&
            entry.status === "pending" &&
            !entry.signal?.aborted &&
            now() < entry.expires
          )
            grants.set(
              directoryGrantId(
                root,
                entry.request.repository,
                entry.request.capability,
              ),
              {
                duration,
                root,
                repository: entry.request.repository,
                capability: entry.request.capability,
              },
            );
        } else if (duration === "session")
          grants.set(entry.id, {
            duration,
            key: entry.key,
            root,
            repository: entry.request.repository,
          });
        tick();
        if (closed || entry.status !== "pending") return false;
        finish(entry, "approved", true);
        return true;
      } catch {
        if (entry.status === "pending") finish(entry, "unavailable");
        return false;
      } finally {
        busy = false;
      }
    },
    tick,
    audit() {
      return audit.map((entry) => ({ ...entry }));
    },
    close() {
      closed = true;
      for (const entry of pending.values())
        if (entry.status === "pending") finish(entry, "denied");
      grants.clear();
    },
  });
  return { authority, host };
}
