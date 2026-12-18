import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { contains } from "../policy";
import type { createApprovalSession } from "../approvals";
import type { createCapabilityAuthority } from "../approvals/capabilities";
import type { HostPrompt } from ".";
import { controlRoot, type Registration } from "./registry";

type Files = ReturnType<typeof createApprovalSession>["host"];
type Capabilities = ReturnType<typeof createCapabilityAuthority>;
type Duration = "once" | "session" | "directory" | "deny";
interface Operation {
  session: string;
  sequence: number;
  verb: string;
  kind?: "file" | "github";
  id?: string;
  preview?: string;
  duration?: Duration;
}
interface Preview {
  prompt: HostPrompt;
  nonce: string;
}
export interface BridgeOptions {
  home: string;
  uid: number;
  session: string;
  client: string;
  project: string;
  grants: { path: string }[];
  python: string;
  files: Files;
  capabilities?: Capabilities;
  failed?(error: Error): Promise<void>;
}

/** Only trusted host surfaces are accepted here; this is never a guest request router. */
export async function startHostApprovalBridge(options: BridgeOptions) {
  const root = controlRoot(options.home, options.uid, true);
  if (
    options.grants.some(
      (grant) => contains(grant.path, root) || contains(root, grant.path),
    )
  )
    throw Error(
      "Host control registry must remain outside every sandbox grant",
    );
  const directory = path.join(root, randomBytes(8).toString("hex"));
  fs.mkdirSync(directory, { mode: 0o700 });
  const socket = path.join(directory, "host.sock");
  if (Buffer.byteLength(socket) > 104) {
    fs.rmdirSync(directory);
    throw Error(
      "Account control path is too long for a private Linux Unix socket",
    );
  }
  const registration: Registration = {
    schema: 1,
    session: options.session,
    client: options.client,
    project: options.project,
    capability: randomBytes(32).toString("hex"),
    socket,
  };
  const record = JSON.stringify(registration);
  if (Buffer.byteLength(record) > 8192) {
    fs.rmdirSync(directory);
    throw Error("Host session identity exceeds the private registry limit");
  }
  const child = spawn(
    options.python,
    ["-I", "-S", path.join(import.meta.dir, "socket.py")],
    {
      env: { HOME: options.home, PATH: "", LANG: "C.UTF-8" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdin.on("error", () => {
    /* Process close owns bridge failure and cancellation. */
  });
  const exited = once(child, "close");
  void exited.catch(() => {});
  const previews = new Map<string, Map<string, Preview>>();
  let closed = false,
    ready = false;
  let resolveReady!: () => void, rejectReady!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const deny = async (preview: Preview) => {
    const binding = { session: options.session, id: preview.prompt.id };
    if (preview.prompt.kind === "file")
      await options.files.decide(binding, false);
    else await options.capabilities?.host.decide(binding, "deny");
  };
  const disconnect = async (connection: string) => {
    const issued = previews.get(connection);
    previews.delete(connection);
    if (issued) for (const preview of issued.values()) await deny(preview);
  };
  const denyPending = async () => {
    for (const binding of options.files.pending())
      await options.files.decide(binding, false);
    for (const binding of options.capabilities?.host.pending() ?? [])
      await options.capabilities!.host.decide(binding, "deny");
  };
  const dispatch = async (
    connection: string,
    request: Operation,
  ): Promise<unknown> => {
    if (request.session !== options.session) throw Error("Session mismatch");
    if (request.verb === "list")
      return [
        ...options.files
          .pending()
          .map((binding) => ({ ...binding, kind: "file" })),
        ...(options.capabilities?.host.pending() ?? []).map((binding) => ({
          ...binding,
          kind: "github",
        })),
      ];
    if (request.verb === "list-grants") {
      const files = (await options.files.restartPlan()).requests;
      const capabilities = options.capabilities
        ? await options.capabilities.authority.list(options.session)
        : [];
      return [
        ...files.map((grant) => ({
          ...grant,
          kind: "file",
          duration: "this session; pending restart or mounted",
          revocable: false,
          warning:
            "Stop the entire session to revoke file access; deleting metadata cannot revoke mounted access",
        })),
        ...capabilities.map((grant) => ({
          ...grant,
          kind: "github",
          revocable: true,
        })),
      ];
    }
    if (request.verb === "revoke") {
      if (!options.capabilities || !request.id || request.kind !== "github")
        throw Error("Revocation unavailable");
      const grants = await options.capabilities.authority.list(options.session);
      if (!grants.some((grant) => grant.id === request.id))
        throw Error("No matching GitHub grant to revoke");
      await options.capabilities.authority.revoke(options.session, request.id);
      return { revoked: true };
    }
    if (!request.id || !request.kind) throw Error("Invalid request binding");
    const key = `${request.kind}:${request.id}`;
    const binding = { session: options.session, id: request.id };
    const issued = previews.get(connection) ?? new Map<string, Preview>();
    previews.set(connection, issued);
    if (request.verb === "preview") {
      if (issued.has(key)) throw Error("Preview already issued");
      const prepared =
        request.kind === "file"
          ? await options.files.prepare(binding)
          : await options.capabilities?.host.prepare(binding);
      if (!prepared) throw Error("Prepared request unavailable or expired");
      const details = Object.fromEntries(
        Object.entries(prepared)
          .filter(([name]) => name !== "durations")
          .map(([name, value]) => [name, String(value)]),
      );
      let durations: HostPrompt["durations"];
      if (request.kind === "file") {
        if (
          !["one read", "this session; restart required"].includes(
            details.duration!,
          )
        )
          throw Error("Unsupported prepared file duration");
        durations = [details.duration === "one read" ? "once" : "session"];
      } else
        durations = (prepared as { durations: HostPrompt["durations"] })
          .durations;
      const prompt: HostPrompt = {
        session: options.session,
        id: request.id,
        kind: request.kind,
        details,
        durations,
      };
      const preview = { prompt, nonce: randomBytes(32).toString("hex") };
      issued.set(key, preview);
      return { prompt, preview: preview.nonce };
    }
    if (request.verb !== "decision") throw Error("Unsupported host verb");
    const preview = issued.get(key);
    if (!preview || preview.nonce !== request.preview)
      throw Error("Preview binding/replay denied");
    issued.delete(key);
    const duration = request.duration;
    if (
      !duration ||
      (duration !== "deny" && !preview.prompt.durations.includes(duration))
    ) {
      await deny(preview);
      throw Error("Duration not authorized");
    }
    return request.kind === "file"
      ? options.files.decide(binding, duration !== "deny")
      : options.capabilities!.host.decide(binding, duration);
  };
  let work = Promise.resolve();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    work = work
      .then(async () => {
        if (line.length > 1024 * 1024)
          throw Error("Oversized host service frame");
        const event = JSON.parse(line);
        if (event.event === "ready") {
          ready = true;
          resolveReady();
          return;
        }
        if (event.event === "disconnect") {
          await disconnect(event.connection);
          return;
        }
        if (
          event.event !== "request" ||
          typeof event.rpc !== "string" ||
          typeof event.connection !== "string"
        )
          throw Error("Invalid host service event");
        let response: { ok: boolean; result?: unknown; error?: string };
        try {
          response = {
            ok: true,
            result: await dispatch(event.connection, event.request),
          };
        } catch {
          await disconnect(event.connection);
          response = {
            ok: false,
            error: "Host operation denied, unavailable or expired",
          };
        }
        if (!child.stdin.destroyed)
          child.stdin.write(
            JSON.stringify({ rpc: event.rpc, response }) + "\n",
          );
      })
      .catch(() => {
        child.kill("SIGTERM");
      });
  });
  child.stderr.resume(); // The helper emits only a fixed generic failure; no credential/protocol logging.
  child.on("error", (error) => {
    rejectReady(error);
  });
  child.on("close", () => {
    if (!ready) rejectReady(Error("Host approval socket could not initialize"));
    work = work.then(async () => {
      for (const connection of [...previews.keys()])
        await disconnect(connection);
      if (!closed && ready) {
        try {
          await denyPending();
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
          await options.failed?.(
            Error("Host approval service closed; session must stop"),
          );
        }
      }
    });
    void work.catch(() => {});
  });
  child.stdin.write(
    JSON.stringify({
      socket,
      session: options.session,
      capability: registration.capability,
      uid: options.uid,
    }) + "\n",
  );
  try {
    await started;
    fs.writeFileSync(path.join(directory, "registry.json"), record, {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    child.kill("SIGTERM");
    try {
      await exited;
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    throw error;
  }
  return {
    directory,
    async close() {
      if (closed) return;
      closed = true;
      try {
        for (const connection of [...previews.keys()])
          await disconnect(connection);
        await denyPending();
      } finally {
        child.stdin.end();
        try {
          await exited;
          await work;
        } finally {
          lines.close();
          fs.rmSync(directory, { recursive: true, force: true });
        }
      }
    },
  };
}
