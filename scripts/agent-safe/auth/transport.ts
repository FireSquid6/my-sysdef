import { rootCertificates } from "node:tls";

// This is an operation transport, not a native-client proxy or an auth adapter.
export const anthropicKeyPlaceholder = "sk-ant-api03-agent-safe-unusable-placeholder";
const routes = {
  "anthropic.messages": "https://api.anthropic.com/v1/messages",
  "anthropic.betaMessages": "https://api.anthropic.com/v1/messages?beta=true",
  "anthropic.refresh": "https://platform.claude.com/v1/oauth/token",
  "codex.responses": "https://chatgpt.com/backend-api/codex/responses",
  "openai.responses": "https://api.openai.com/v1/responses",
  "codex.refresh": "https://auth.openai.com/oauth/token",
} as const;

export type ModelOperation = keyof typeof routes;
export const transportLimits = Object.freeze({
  requestBytes: 8 * 1024 * 1024, responseBytes: 32 * 1024 * 1024,
});

function parseJson(text: string): Record<string, unknown> {
  try { return JSON.parse(text); } catch { throw new Error("Invalid model JSON"); }
}
export const modelHeaderNames = [
  "authorization", "x-api-key", "content-type", "accept", "anthropic-version", "anthropic-beta",
  "chatgpt-account-id", "openai-beta", "session_id", "session-id", "x-client-request-id",
  "user-agent", "x-app", "originator", "anthropic-dangerous-direct-browser-access",
  "x-stainless-arch", "x-stainless-lang", "x-stainless-os", "x-stainless-package-version",
  "x-stainless-runtime", "x-stainless-runtime-version", "x-stainless-retry-count", "x-stainless-timeout",
] as const;
const allowedHeaders = new Set<string>(modelHeaderNames);
export const modelResponseHeaderNames = [
  "content-type", "retry-after", "request-id", "x-request-id", "x-should-retry",
] as const;

export interface ModelPolicy {
  operations: readonly ModelOperation[];
  models: readonly string[];
  maxConcurrent: number;
}

export interface ModelRequest {
  operation: ModelOperation;
  headers: Record<string, string>;
  body: Uint8Array;
  signal: AbortSignal;
}

export type NativeAuthForwarder = (
  request: ModelRequest, send: (headers: Headers, body: Uint8Array) => Promise<Response>,
) => Promise<Response>;

function validateRefresh(operation: ModelOperation, body: Uint8Array): Uint8Array {
  if (!operation.endsWith(".refresh")) return body;
  const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  let fields: Record<string, unknown>;
  if (operation === "anthropic.refresh") {
    fields = parseJson(text);
    if (!fields || Array.isArray(fields) || typeof fields !== "object") throw new Error("Invalid refresh body");
  } else {
    const params = new URLSearchParams(text);
    if ([...params.keys()].length !== new Set(params.keys()).size) throw new Error("Duplicate refresh field");
    fields = Object.fromEntries(params);
  }
  const clientId = operation === "anthropic.refresh"
    ? "9d1c250a-e61b-44d9-88ed-5944d1962f5e" : "app_EMoamEEZ73f0CkXaXp7hrann";
  const scopeNames = new Set([
    "org:create_api_key", "user:profile", "user:inference", "user:sessions:claude_code",
    "user:mcp_servers", "user:file_upload",
  ]);
  const withScope = operation === "anthropic.refresh" && typeof fields.scope === "string"
    && fields.scope.length > 0 && fields.scope.split(" ").every(scope => scopeNames.has(scope));
  const expectedFields = withScope ? "client_id,grant_type,refresh_token,scope" : "client_id,grant_type,refresh_token";
  if (Object.keys(fields).sort().join(",") !== expectedFields
    || fields.grant_type !== "refresh_token" || fields.client_id !== clientId
    || typeof fields.refresh_token !== "string" || fields.refresh_token.length === 0) {
    throw new Error("Invalid refresh body");
  }
  return operation === "anthropic.refresh" ? new TextEncoder().encode(JSON.stringify(fields)) : body;
}

export function validateModelRequest(
  request: ModelRequest, policy: ModelPolicy,
): { url: string; headers: Headers; body: Uint8Array } {
  if (!Object.hasOwn(routes, request.operation) || !policy.operations.includes(request.operation)) {
    throw new Error("Unsupported model operation");
  }
  if (!(request.body instanceof Uint8Array) || request.body.byteLength > transportLimits.requestBytes) {
    throw new Error("Invalid request size");
  }
  let body = request.body;
  if (!request.operation.endsWith(".refresh")) {
    const payload = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(request.body));
    if (!payload || typeof payload.model !== "string" || !policy.models.includes(payload.model)) {
      throw new Error("Model denied");
    }
    // Forward the validated interpretation, not ambiguous duplicate-key JSON for another parser.
    body = new TextEncoder().encode(JSON.stringify(payload));
  }
  const headers = new Headers();
  let headerBytes = 0;
  for (const [name, value] of Object.entries(request.headers)) {
    if (!allowedHeaders.has(name.toLowerCase()) || typeof value !== "string" || /[\r\n\0]/.test(value)) {
      throw new Error("Unsupported request header");
    }
    headerBytes += new TextEncoder().encode(name + value).byteLength;
    if (headerBytes > 16 * 1024 || headers.has(name)) throw new Error("Invalid request headers");
    headers.set(name, value);
  }
  if (request.operation.endsWith(".refresh")) {
    const expected = request.operation === "anthropic.refresh"
      ? "application/json" : "application/x-www-form-urlencoded";
    if (headers.get("content-type") !== expected) throw new Error("Invalid refresh content type");
    body = validateRefresh(request.operation, body);
  } else {
    headers.set("content-type", "application/json");
  }
  if (body.byteLength > transportLimits.requestBytes) throw new Error("Normalized request exceeds limit");
  return { url: routes[request.operation], headers, body };
}

function boundedBody(
  body: ReadableStream<Uint8Array>, signal: AbortSignal, onFinish: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let received = 0;
  let finished = false;
  let abort: () => void;
  // Cancellation must not leak upstream error text after the stream has its terminal result.
  const cancelReader = () => reader.cancel().catch(() => undefined);
  const cleanup = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", abort);
    onFinish();
  };
  return new ReadableStream({
    start(controller) {
      abort = () => {
        if (finished) return;
        cleanup();
        controller.error(new Error("Model request aborted"));
        void cancelReader();
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    },
    async pull(controller) {
      try {
        const next = await reader.read();
        if (finished) return;
        if (next.done) {
          cleanup();
          controller.close();
          return;
        }
        received += next.value.byteLength;
        if (received > transportLimits.responseBytes) throw new Error("Response limit");
        controller.enqueue(next.value);
      } catch {
        if (finished) return;
        cleanup();
        controller.error(new Error("Model response failed or exceeded limit"));
        await cancelReader();
      }
    },
    async cancel() {
      cleanup();
      await cancelReader();
    },
  }, { highWaterMark: 0 });
}

// The injected upstream is trusted host code; never obtain it from a sandbox request.
async function forwardModelRequest(
  request: ModelRequest, policy: ModelPolicy,
  upstream: (url: string, init: RequestInit) => Promise<Response>, onFinish: () => void,
  nativeAuth?: NativeAuthForwarder,
): Promise<Response> {
  try {
    const { url, headers, body } = validateModelRequest(request, policy);
    request.signal.throwIfAborted();
    const send = async (outgoingHeaders: Headers, outgoingBody: Uint8Array) => {
      const validated = validateModelRequest({ ...request,
        headers: Object.fromEntries(outgoingHeaders), body: outgoingBody }, policy);
      return upstream(url, {
        method: "POST", headers: validated.headers, body: new Uint8Array(validated.body),
        redirect: "manual", signal: request.signal,
      });
    };
    const response = nativeAuth
      ? await nativeAuth({ ...request, headers: Object.fromEntries(headers), body }, send)
      : await send(headers, body);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error("Redirect denied");
    }
    const safeHeaders = new Headers();
    let responseHeaderBytes = 0;
    for (const name of modelResponseHeaderNames) {
      const value = response.headers.get(name);
      if (value === null) continue;
      responseHeaderBytes += new TextEncoder().encode(name + value).byteLength;
      if (responseHeaderBytes > 16 * 1024) throw new Error("Response headers exceed limit");
      safeHeaders.set(name, value);
    }
    if (!response.body) onFinish();
    return new Response(response.body ? boundedBody(response.body, request.signal, onFinish) : null, {
      status: response.status, headers: safeHeaders,
    });
  } catch {
    onFinish();
    // Provider/network errors can embed credentials and request bodies.
    throw new Error("Model transport refused or failed");
  }
}

const upstreamTrust = [...rootCertificates];
async function directUpstream(url: string, init: RequestInit): Promise<Response> {
  if (Bun.version !== "1.4.4" || upstreamTrust.length === 0) {
    throw new Error("Direct model transport requires validated Bun 1.4.4 and bundled trust roots");
  }
  // Bun documents proxy:false; older repository declarations only type proxy as string.
  return fetch(url, { ...init, proxy: false,
    tls: { rejectUnauthorized: true, ca: upstreamTrust },
  } as unknown as RequestInit);
}

export function createModelForwarder(
  policy: ModelPolicy, upstream: (url: string, init: RequestInit) => Promise<Response> = directUpstream,
  options: { nativeAuth?: NativeAuthForwarder } = {},
): (request: ModelRequest) => Promise<Response> {
  if (!Number.isInteger(policy.maxConcurrent) || policy.maxConcurrent < 1 || policy.maxConcurrent > 16) {
    throw new Error("Invalid model concurrency limit");
  }
  const snapshot = { ...policy, operations: [...policy.operations], models: [...policy.models] };
  const nativeAuth = options.nativeAuth;
  let active = 0;
  return async request => {
    if (active >= snapshot.maxConcurrent) throw new Error("Model concurrency limit");
    active++;
    let released = false;
    return forwardModelRequest(request, snapshot, upstream, () => {
      if (released) return;
      released = true;
      active--;
    }, nativeAuth);
  };
}
