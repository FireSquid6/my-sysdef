import type { createApprovalSession } from "./index";
import type { AccessForward } from "./relay";

/** Host-only request dispatcher, distinct from both model and host-decision authorities. */
export function createAccessOperation(
  session: string,
  surface: ReturnType<typeof createApprovalSession>["request"],
  failed: () => void,
): AccessForward {
  return async (body, signal) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", failed, { once: true });
    let result: object = { status: "denied" };
    try {
      if (body.length > 16384) return Buffer.from(JSON.stringify(result));
      const message = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      );
      const keys = Object.keys(message).sort().join(",");
      if (message.session === session) {
        if (message.op === "request" && keys === "op,request,session") {
          const submitted = surface.submit(message.request);
          result =
            submitted.status === "pending" && submitted.id
              ? await surface.wait({ session, id: submitted.id })
              : submitted;
        } else if (
          ["status", "take"].includes(message.op) &&
          keys === "id,op,session" &&
          typeof message.id === "string" &&
          message.id.length <= 64
        )
          result = surface[message.op as "status" | "take"]({
            session,
            id: message.id,
          });
      }
    } catch {
      result = { status: "denied" };
    } finally {
      signal.removeEventListener("abort", failed);
    }
    return Buffer.from(JSON.stringify(result));
  };
}
