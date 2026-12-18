import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { createApprovalSession } from "./index";

type RequestSurface = ReturnType<typeof createApprovalSession>["request"];

/** Dedicated supervisor-created pipes. A request waits for host decision; no approval verbs exist. */
export function serveRequestChannel(
  input: Readable,
  output: Writable,
  session: string,
  surface: RequestSurface,
  failed: () => void,
) {
  let buffer = "";
  let stopped = false;
  let pumping = false;
  let outstanding = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    input.destroy();
    output.destroy();
    failed();
  };
  const pump = async () => {
    if (pumping || stopped) return;
    pumping = true;
    try {
      while (!stopped && buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let response: object = { status: "denied" };
        try {
          const message = JSON.parse(line);
          if (message && message.session === session) {
            const keys = Object.keys(message).sort().join(",");
            if (message.op === "request" && keys === "op,request,session") {
              const submitted = surface.submit(message.request);
              response = submitted;
              if (submitted.status === "pending" && submitted.id) {
                outstanding = true;
                response = await surface.wait({ session, id: submitted.id });
                outstanding = false;
              }
            } else if (
              ["status", "take"].includes(message.op) &&
              keys === "id,op,session" &&
              typeof message.id === "string" &&
              message.id.length <= 64
            )
              response = surface[message.op as "status" | "take"]({
                session,
                id: message.id,
              });
          }
        } catch {
          response = { status: "denied" };
        }
        if (stopped) return;
        if (!output.write(JSON.stringify(response) + "\n")) {
          input.pause();
          await once(output, "drain");
          input.resume();
        }
      }
    } catch {
      stop();
    } finally {
      pumping = false;
    }
  };
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 16384) return stop();
    void pump();
  });
  input.on("error", stop);
  output.on("error", stop);
  input.on("end", () => {
    if (outstanding || buffer) stop();
    else output.end();
  });
  return stop;
}
