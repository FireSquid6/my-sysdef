import path from "node:path";
import type { Association } from "../adapters";
import type { ModelRequest } from "../auth/transport";

export interface PersistedToolResult {
  toolCallID: string;
  requestID: string;
  status: "approved-one-time-read" | "approved-session-grant-pending-restart";
}

function pendingResults(
  toolCallID: string,
  content: unknown,
  textType: "text" | "input_text",
): PersistedToolResult[] {
  if (!toolCallID || toolCallID.length > 256) return [];
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content
            .filter(
              (part) =>
                part?.type === textType && typeof part.text === "string",
            )
            .map((part) => part.text as string)
        : [];
  const results: PersistedToolResult[] = [];
  for (const text of texts)
    for (const line of text.split(/\r?\n/)) {
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        value &&
        typeof value.id === "string" &&
        value.id.length > 0 &&
        value.id.length <= 256 &&
        value.status === "approved-session-grant-pending-restart" &&
        Object.keys(value).sort().join(",") === "id,status"
      )
        results.push({ requestID: value.id, toolCallID, status: value.status });
    }
  return results;
}

export function observedToolResults(
  request: ModelRequest,
): PersistedToolResult[] {
  const anthropic = ["anthropic.messages", "anthropic.betaMessages"].includes(
    request.operation,
  );
  const responses = ["codex.responses", "openai.responses"].includes(
    request.operation,
  );
  if (!anthropic && !responses) return [];
  const body = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(request.body),
  );
  const results: PersistedToolResult[] = [];
  if (responses) {
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (
        !["function_call_output", "custom_tool_call_output"].includes(
          item?.type,
        ) ||
        typeof item.call_id !== "string" ||
        item.call_id.includes("|")
      )
        continue;
      results.push(...pendingResults(item.call_id, item.output, "input_text"));
    }
    return results;
  }
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (
        block?.type !== "tool_result" ||
        block.is_error ||
        typeof block.tool_use_id !== "string"
      )
        continue;
      results.push(...pendingResults(block.tool_use_id, block.content, "text"));
    }
  }
  return results;
}

/** Host-only: association/state come from private authority, never guest path or resume input. */
export async function verifyPersistedToolResult(
  options: PersistedToolResult & {
    python: string;
    state: string;
    association: Association;
    signal?: AbortSignal;
    wait?: boolean;
  },
): Promise<boolean> {
  const child = Bun.spawn(
    [options.python, "-I", path.join(import.meta.dir, "persistence.py")],
    {
      env: {},
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      signal: options.signal,
    },
  );
  child.stdin.write(
    JSON.stringify({
      association: options.association,
      state: options.state,
      toolCallID: options.toolCallID,
      requestID: options.requestID,
      status: options.status,
      wait: options.wait ?? false,
    }),
  );
  child.stdin.end();
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  if (code !== 0 || output.length > 1024)
    throw Error("Native persistence verification failed");
  const result = JSON.parse(output) as { persisted?: boolean };
  if (
    Object.keys(result).join(",") !== "persisted" ||
    typeof result.persisted !== "boolean"
  )
    throw Error("Invalid native persistence result");
  return result.persisted;
}
