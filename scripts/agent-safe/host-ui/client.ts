import net from "node:net";
import { once } from "node:events";
import { readHostRegistry, type Registration } from "./registry";
import {
  openHostApprovalUI,
  type HostApprovalChannel,
  type HostPrompt,
} from ".";

/** Private host API: registry credentials never become CLI options, guest env or output. */
export async function connectHostRegistration(
  registration: Registration,
): Promise<HostApprovalChannel> {
  const socket = net.createConnection({ path: registration.socket });
  await once(socket, "connect");
  socket.setEncoding("utf8");
  const disconnected = new AbortController();
  let sequence = 0,
    buffer = "",
    closed = false;
  let waiting:
    | {
        sequence: number;
        resolve(value: unknown): void;
        reject(error: Error): void;
      }
    | undefined;
  const fail = () => {
    closed = true;
    disconnected.abort();
    waiting?.reject(
      Error("Host approval channel closed; pending requests denied"),
    );
    waiting = undefined;
  };
  socket.on("error", fail);
  socket.on("close", fail);
  socket.on("data", (data) => {
    buffer += data;
    if (Buffer.byteLength(buffer) > 1024 * 1024) {
      socket.destroy();
      return;
    }
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const pending = waiting;
    waiting = undefined;
    try {
      const response = JSON.parse(line);
      if (!pending || response.sequence !== pending.sequence || buffer.length)
        throw Error("Host response binding/replay denied");
      if (!response.ok)
        throw Error("Host approval operation denied or unavailable");
      pending.resolve(response.result);
    } catch (error) {
      pending?.reject(
        error instanceof Error ? error : Error("Invalid host response"),
      );
      socket.destroy();
    }
  });
  const request = (operation: Record<string, unknown>): Promise<unknown> => {
    if (closed || waiting)
      return Promise.reject(
        Error("Host channel closed or already has an operation"),
      );
    return new Promise((resolve, reject) => {
      const current = sequence++;
      waiting = { sequence: current, resolve, reject };
      socket.write(
        JSON.stringify({
          ...operation,
          session: registration.session,
          capability: registration.capability,
          sequence: current,
        }) + "\n",
      );
    });
  };
  const prepared = new Map<
    string,
    { kind: HostPrompt["kind"]; preview: string }
  >();
  return {
    signal: disconnected.signal,
    async pending() {
      const bindings = (await request({ verb: "list" })) as {
        session: string;
        id: string;
        kind: HostPrompt["kind"];
      }[];
      const prompts: HostPrompt[] = [];
      for (const binding of bindings) {
        if (
          binding.session !== registration.session ||
          prepared.has(binding.id)
        )
          throw Error("Host request binding changed or repeated");
        const result = (await request({
          verb: "preview",
          kind: binding.kind,
          id: binding.id,
        })) as { prompt: HostPrompt; preview: string };
        if (
          result.prompt.session !== registration.session ||
          result.prompt.id !== binding.id ||
          result.prompt.kind !== binding.kind
        )
          throw Error("Host preview binding mismatch");
        prepared.set(binding.id, {
          kind: binding.kind,
          preview: result.preview,
        });
        prompts.push(result.prompt);
      }
      return prompts;
    },
    async decide(binding) {
      const preview = prepared.get(binding.id);
      if (binding.session !== registration.session)
        throw Error("Host decision session mismatch");
      if (!preview && binding.duration === "deny") return;
      if (!preview)
        throw Error("Host decision requires exact prepared request");
      prepared.delete(binding.id);
      const result = await request({
        verb: "decision",
        id: binding.id,
        kind: preview.kind,
        preview: preview.preview,
        duration: binding.duration,
      });
      if (
        binding.duration !== "deny" &&
        result !== true &&
        ![
          "approved-one-time-read",
          "approved-session-grant-pending-restart",
        ].includes((result as { status?: string })?.status ?? "")
      )
        throw Error(
          "Host decision did not authorize the operation: expired, unavailable or denied",
        );
    },
    async grants() {
      const grants = (await request({ verb: "list-grants" })) as (Record<
        string,
        unknown
      > & { id: string; kind: string; revocable: boolean })[];
      return grants.map((grant) => ({
        session: registration.session,
        id: grant.id,
        revocable: grant.kind === "github" && grant.revocable === true,
        details: Object.fromEntries(
          Object.entries(grant).map(([name, value]) => [name, String(value)]),
        ),
      }));
    },
    async revoke(binding) {
      if (binding.session !== registration.session)
        throw Error("Host revoke session mismatch");
      await request({ verb: "revoke", kind: "github", id: binding.id });
    },
    async close() {
      if (!closed) {
        const ended = once(socket, "close");
        socket.end();
        await ended;
      }
    },
  };
}

export async function registeredApprovalChannel(
  home: string,
  uid: number,
): Promise<HostApprovalChannel> {
  const channels = new Map<string, HostApprovalChannel>();
  const disconnected = new AbortController();
  try {
    for (const registration of readHostRegistry(home, uid)) {
      if (channels.has(registration.session))
        throw Error("Duplicate authorization session in host registry");
      const channel = await connectHostRegistration(registration);
      channel.signal?.addEventListener("abort", () => disconnected.abort(), {
        once: true,
      });
      if (channel.signal?.aborted) disconnected.abort();
      channels.set(registration.session, channel);
    }
  } catch (error) {
    await Promise.all([...channels.values()].map((channel) => channel.close()));
    throw error;
  }
  return {
    signal: disconnected.signal,
    pending: async () =>
      (
        await Promise.all(
          [...channels.values()].map((channel) => channel.pending()),
        )
      ).flat(),
    async decide(binding) {
      const channel = channels.get(binding.session);
      if (!channel)
        throw Error("Authorization session is no longer registered");
      await channel.decide(binding);
    },
    grants: async () =>
      (
        await Promise.all(
          [...channels.values()].map((channel) => channel.grants!()),
        )
      ).flat(),
    async revoke(binding) {
      const channel = channels.get(binding.session);
      if (!channel)
        throw Error("Authorization session is no longer registered");
      await channel.revoke!(binding);
    },
    close: async () => {
      disconnected.abort();
      await Promise.all(
        [...channels.values()].map((channel) => channel.close()),
      );
    },
  };
}
export async function openRegisteredApprovals(
  home: string,
  uid: number,
): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error("Host approvals require a separate host terminal");
  return openHostApprovalUI(await registeredApprovalChannel(home, uid));
}
