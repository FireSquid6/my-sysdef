import { Effect, ManagedRuntime, Logger, Layer } from "effect";
import { zstdCompressSync } from "node:zlib";
import { directFetch, nativeRefreshFetch, type Upstream } from "./network.ts";

let fetchOwner: typeof fetch | undefined;
import type { Global } from "@opencode/util/global";
import { Credential } from "@opencode/core/credential";
import { Integration } from "@opencode/core/integration";
import { coreLayer, registerNativeOAuth, resolveSelected } from "./core.ts";
import {
  limits,
  canonicalOperation,
  supportedMethods,
  type SupportedMethod,
  type SupportedProvider,
  type AuthRequest,
} from "./protocol.ts";
export { validateOperation, type AuthRequest } from "./protocol.ts";
export { prepareGuestAuth } from "./guest.ts";
export interface HostSelection {
  roots: Global.Interface;
  database: string;
  provider: SupportedProvider;
  credentialID: string;
  method: SupportedMethod;
  models: readonly string[];
  sessionID: string;
}

// Host-only launch-time inspection; never expose this operation over a guest pipe.
export async function inspectSelectedAuth(
  identity: Pick<HostSelection, "roots" | "database" | "provider">,
) {
  if (!["openai", "anthropic"].includes(identity.provider))
    throw new Error("Unsupported native provider");
  const runtime = ManagedRuntime.make(
    coreLayer(identity.roots, identity.database).pipe(
      Layer.provideMerge(Logger.layer([])),
    ),
  );
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const integration = yield* Integration.Service;
        const credentials = yield* Credential.Service;
        const connection = yield* integration.connection.active(
          Integration.ID.make(identity.provider),
        );
        if (!connection || connection.type !== "credential")
          return yield* Effect.die("No selected persisted credential");
        const selected = yield* credentials.get(connection.id);
        if (
          selected?.value.type === "key" &&
          selected.value.metadata &&
          Object.keys(selected.value.metadata).length
        ) {
          return yield* Effect.die("Custom native key metadata unsupported");
        }
        const method =
          selected?.value.type === "key"
            ? "key"
            : selected?.value.type === "oauth"
              ? selected.value.methodID
              : undefined;
        if (
          !method ||
          !supportedMethods.includes(method as SupportedMethod) ||
          (identity.provider !== "openai" && method !== "key")
        ) {
          return yield* Effect.die("Unsupported native credential method");
        }
        return {
          credentialID: connection.id,
          method: method as SupportedMethod,
        };
      }),
    );
  } catch {
    throw new Error("Selected native authentication unavailable");
  } finally {
    await runtime.dispose();
  }
}

// Host-only API: selection and fetch are trusted launcher wiring, never pipe data.
export async function createAuthWorker(
  selection: HostSelection,
  upstream?: Upstream,
) {
  if (
    !/^[a-zA-Z0-9_-]{1,128}$/.test(selection.sessionID) ||
    !selection.credentialID ||
    selection.models.length === 0 ||
    selection.models.length > 64 ||
    selection.models.some(
      (model) =>
        typeof model !== "string" || model.length === 0 || model.length > 128,
    ) ||
    !supportedMethods.includes(selection.method) ||
    !["openai", "anthropic"].includes(selection.provider) ||
    (selection.provider === "anthropic" && selection.method !== "key")
  )
    throw new Error("Unsupported host auth selection");
  if (fetchOwner)
    throw new Error("Native auth requires a dedicated worker process");
  const previousFetch = globalThis.fetch;
  const direct = directFetch(previousFetch);
  const refreshFetch = nativeRefreshFetch(direct, selection.method);
  globalThis.fetch = refreshFetch;
  fetchOwner = refreshFetch;
  const forward = upstream ?? direct;
  const restoreFetch = () => {
    if (globalThis.fetch === refreshFetch) globalThis.fetch = previousFetch;
    if (fetchOwner === refreshFetch) fetchOwner = undefined;
  };
  const fixed = {
    ...selection,
    roots: { ...selection.roots },
    models: [...selection.models],
  };
  const native = Layer.effectDiscard(registerNativeOAuth).pipe(
    Layer.provideMerge(coreLayer(fixed.roots, fixed.database)),
  );
  const runtime = ManagedRuntime.make(
    native.pipe(Layer.provideMerge(Logger.layer([]))),
  );
  try {
    await runtime.runPromise(Effect.void);
  } catch {
    await runtime.dispose();
    restoreFetch();
    throw new Error("Native OAuth initialization failed");
  }
  let closed = false;
  let closing: Promise<void> | undefined;
  let active: AbortController | undefined;
  let cancelActive: (() => Promise<void>) | undefined;
  const request = async (input: AuthRequest): Promise<Response> => {
    const { url, body: bodyBytes } = canonicalOperation(input, fixed);
    const nativeBeta = input.anthropicBeta;
    if (
      closed ||
      active ||
      input.signal.aborted ||
      globalThis.fetch !== refreshFetch
    )
      throw new Error("OpenCode auth worker unavailable");
    const controller = new AbortController();
    active = controller;
    const abort = () => controller.abort();
    input.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 120_000);
    const finish = () => {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", abort);
      if (active === controller) {
        active = undefined;
        cancelActive = undefined;
      }
    };
    cancelActive = async () => {
      controller.abort();
      finish();
    };
    try {
      const credential = await runtime.runPromise(
        resolveSelected(fixed.credentialID, fixed.method, fixed.provider),
        { signal: controller.signal },
      );
      const sharing = fixed.method === "chatgpt-token-sharing";
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "opencode/latest/2.2.5/cli",
      };
      let upstreamBody = bodyBytes;
      if (fixed.provider === "anthropic") {
        if (credential.type !== "key")
          throw new Error("Unsupported Anthropic credential");
        headers["x-api-key"] = credential.key;
        headers["anthropic-version"] = "2023-06-01";
        headers["anthropic-beta"] =
          nativeBeta ?? "interleaved-thinking-2025-05-14";
      } else {
        const token =
          credential.type === "oauth" ? credential.access : credential.key;
        headers.authorization = `Bearer ${token}`;
        headers["session-id"] = fixed.sessionID;
        if (credential.type === "oauth") {
          headers["content-encoding"] = "zstd";
          upstreamBody = Uint8Array.from(zstdCompressSync(bodyBytes));
        }
      }
      if (sharing) {
        headers["thread-id"] = fixed.sessionID;
        headers["x-client-request-id"] = fixed.sessionID;
      } else if (credential.type === "oauth") {
        headers.originator = "opencode";
        headers["x-codex-beta-features"] = "remote_compaction_v2";
        const account = credential.metadata?.accountID;
        if (typeof account === "string")
          headers["chatgpt-account-id"] = account;
      }
      const response = await forward(url, {
        method: "POST",
        headers,
        body: upstreamBody,
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error("Native model request failed");
      }
      const type = response.headers.get("content-type")?.split(";")[0]?.trim();
      if (type !== "text/event-stream" && type !== "application/json") {
        await response.body.cancel();
        throw new Error("Unsupported model response type");
      }
      const reader = response.body.getReader();
      cancelActive = async () => {
        controller.abort();
        try {
          await reader.cancel();
        } finally {
          finish();
        }
      };
      let received = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(output) {
          try {
            const part = await reader.read();
            if (part.done) {
              finish();
              output.close();
              return;
            }
            received += part.value.length;
            if (received > limits.responseBytes)
              throw new Error("Response limit");
            output.enqueue(part.value);
          } catch {
            controller.abort();
            await reader.cancel().catch(() => undefined);
            finish();
            output.error(new Error("Native model response failed"));
          }
        },
        async cancel() {
          controller.abort();
          try {
            await reader.cancel();
          } finally {
            finish();
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": type },
      });
    } catch {
      controller.abort();
      finish();
      throw new Error("Native OpenCode auth operation failed");
    }
  };
  return {
    request,
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        try {
          await cancelActive?.();
        } finally {
          try {
            // A canceled waiter must not cancel the vendor-owned rotating refresh.
            await runtime.runPromise(
              Effect.gen(function* () {
                const credentials = yield* Credential.Service;
                yield* credentials.lock(
                  Credential.ID.make(fixed.credentialID),
                  Effect.succeed(undefined),
                );
              }).pipe(Effect.exit),
            );
          } finally {
            try {
              await runtime.dispose();
            } finally {
              restoreFetch();
            }
          }
        }
      })();
      return closing;
    },
  };
}
