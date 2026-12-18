import { createInterface } from "node:readline/promises";
import { terminalSafe } from "../approvals/display";

export interface HostPrompt {
  /** Identity comes from the authenticated host-only channel, never a tool message. */
  session: string;
  id: string;
  kind: "file" | "github";
  details: Record<string, string>;
  durations: ("once" | "session" | "directory")[];
}
export interface HostGrant {
  session: string;
  id: string;
  details: Record<string, string>;
  revocable: boolean;
}
export interface HostApprovalChannel {
  signal?: AbortSignal;
  /** Prepared exact details only; host pins file descriptors before returning these. */
  pending(): Promise<HostPrompt[]>;
  decide(binding: {
    session: string;
    id: string;
    duration: "once" | "session" | "directory" | "deny";
  }): Promise<void>;
  grants?(): Promise<HostGrant[]>;
  revoke?(binding: { session: string; id: string }): Promise<void>;
  /** Cancels outstanding UI-bound requests on disconnect/failure. */
  close(): Promise<void>;
}
export interface HostTerminal {
  /** Must be a host TTY, not guest PTY or redirected agent input. */
  isTTY: boolean;
  write(text: string): void;
  question(text: string): Promise<string>;
}

/** Channel authentication/peer binding belongs to the trusted supervisor, not UI text. */
export async function openHostApprovalUI(
  channel: HostApprovalChannel,
): Promise<number> {
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const cancellation = new AbortController();
  input.once("close", () => cancellation.abort());
  input.on("SIGINT", () => {
    cancellation.abort();
    input.close();
  });
  const disconnected = () => {
    cancellation.abort();
    input.close();
  };
  channel.signal?.addEventListener("abort", disconnected, { once: true });
  if (channel.signal?.aborted) disconnected();
  try {
    return await runHostApprovalUI(channel, {
      isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
      write: (text) => {
        process.stdout.write(text);
      },
      question: (text) => input.question(text, { signal: cancellation.signal }),
    });
  } finally {
    channel.signal?.removeEventListener("abort", disconnected);
    input.close();
  }
}

export async function runHostApprovalUI(
  channel: HostApprovalChannel,
  terminal: HostTerminal,
): Promise<number> {
  let pending: HostPrompt[] = [];
  const decided = new Set<HostPrompt>();
  try {
    if (!terminal.isTTY)
      throw Error(
        "Host approvals require a separate host terminal; no decisions made",
      );
    pending = await channel.pending();
    for (const prompt of pending) {
      const fields = [
        "client",
        "project",
        "reason",
        "warning",
        ...(prompt.kind === "file"
          ? ["target", "kind", "mode", "duration"]
          : ["root", "account", "repository", "exact", "capability"]),
      ];
      if (
        fields.some((field) => typeof prompt.details[field] !== "string") ||
        !prompt.details.warning
      )
        throw Error(
          "Incomplete prepared approval details; denied without prompting",
        );
      terminal.write(
        `\n${terminalSafe(prompt.kind)} request ${terminalSafe(prompt.id)}\n`,
      );
      terminal.write(`Session: ${terminalSafe(prompt.session)}\n`);
      for (const [name, value] of Object.entries(prompt.details))
        terminal.write(`${terminalSafe(name)}: ${terminalSafe(value)}\n`);
      terminal.write(
        `Duration choices: ${prompt.durations.map(terminalSafe).join(", ")}\n`,
      );
      const answer = await terminal.question(
        "Type exact duration to approve, or Enter to deny: ",
      );
      const duration =
        prompt.durations.find((option) => option === answer) ?? "deny";
      await channel.decide({
        session: prompt.session,
        id: prompt.id,
        duration,
      });
      decided.add(prompt);
    }
    if (!pending.length) terminal.write("No pending approvals.\n");
    const grants = (await channel.grants?.()) ?? [];
    for (const grant of grants) {
      terminal.write(
        `Grant ${terminalSafe(grant.session)}/${terminalSafe(grant.id)}\n`,
      );
      for (const [name, value] of Object.entries(grant.details))
        terminal.write(`${terminalSafe(name)}: ${terminalSafe(value)}\n`);
    }
    const revocable = grants.filter((grant) => grant.revocable);
    if (revocable.length && channel.revoke) {
      const selected = await terminal.question(
        "Type exact SESSION/GRANT-ID to revoke, or Enter to finish: ",
      );
      const grant = revocable.find(
        (grant) => `${grant.session}/${grant.id}` === selected,
      );
      if (grant) await channel.revoke({ session: grant.session, id: grant.id });
    }
    return 0;
  } finally {
    // An interrupted UI cannot leave its displayed requests pending or approve later.
    try {
      for (const prompt of pending)
        if (!decided.has(prompt))
          await channel.decide({
            session: prompt.session,
            id: prompt.id,
            duration: "deny",
          });
    } finally {
      await channel.close();
    }
  }
}
