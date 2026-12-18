export const supportedOAuthMethods = [
  "chatgpt-browser",
  "chatgpt-headless",
  "chatgpt-token-sharing",
] as const;
export const supportedMethods = [...supportedOAuthMethods, "key"] as const;
export type SupportedMethod = (typeof supportedMethods)[number];
export type SupportedProvider = "openai" | "anthropic";
export type NativeRoots = Record<
  | "home"
  | "data"
  | "cache"
  | "config"
  | "state"
  | "tmp"
  | "bin"
  | "log"
  | "repos",
  string
>;
export interface WorkerConfiguration {
  roots: NativeRoots;
  database: string;
  provider: SupportedProvider;
  models: readonly string[];
  sessionID: string;
  scopeToken: string;
  preparedNativeIdentity: true;
  expectedCredentialID: string | null;
  expectedMethod: SupportedMethod | null;
  guestDirectory: string | null;
}
export const limits = Object.freeze({
  requestBytes: 8 * 1024 * 1024,
  responseBytes: 32 * 1024 * 1024,
});
export type AuthOperation =
  | "codex.responses"
  | "openai.responses"
  | "anthropic.messages"
  | "anthropic.betaMessages";
const nativeBetas = new Set([
  "interleaved-thinking-2025-05-14",
  "compact-2026-01-12",
  "mid-conversation-output-config-2026-07-01",
  "fast-mode-2026-02-01",
  "thinking-binding-controls-2026-08-01",
]);
export interface AuthRequest {
  operation: AuthOperation;
  body: Uint8Array;
  signal: AbortSignal;
  anthropicBeta?: string;
}

export function selectedOperation(selection: {
  provider: SupportedProvider;
  method: SupportedMethod;
}): AuthOperation {
  return selection.provider === "anthropic"
    ? "anthropic.betaMessages"
    : selection.method === "key" || selection.method === "chatgpt-token-sharing"
      ? "openai.responses"
      : "codex.responses";
}

export function allowedOperations(selection: {
  provider: SupportedProvider;
  method: SupportedMethod;
}): readonly AuthOperation[] {
  return selection.provider === "anthropic"
    ? ["anthropic.messages", "anthropic.betaMessages"]
    : [selectedOperation(selection)];
}

export function canonicalOperation(
  request: AuthRequest,
  selection: {
    provider: SupportedProvider;
    method: SupportedMethod;
    models: readonly string[];
  },
) {
  if (
    !request ||
    Object.keys(request).some(
      (key) => !["operation", "body", "signal", "anthropicBeta"].includes(key),
    ) ||
    !(request.body instanceof Uint8Array) ||
    !(request.signal instanceof AbortSignal) ||
    request.body.length > limits.requestBytes ||
    !supportedMethods.includes(selection.method) ||
    !["openai", "anthropic"].includes(selection.provider) ||
    (selection.provider === "anthropic" && selection.method !== "key")
  ) {
    throw new Error("Unsupported OpenCode auth operation");
  }
  if (!allowedOperations(selection).includes(request.operation))
    throw new Error("Unsupported OpenCode auth operation");
  if (
    request.anthropicBeta !== undefined &&
    (selection.provider !== "anthropic" ||
      typeof request.anthropicBeta !== "string" ||
      request.anthropicBeta.length > 512 ||
      request.anthropicBeta.split(",").length > 5 ||
      request.anthropicBeta
        .split(",")
        .some((value) => !nativeBetas.has(value.trim())))
  ) {
    throw new Error("Unsupported native beta feature");
  }
  const body: unknown = JSON.parse(
    new TextDecoder("utf8", { fatal: true }).decode(request.body),
  );
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    !("model" in body) ||
    typeof body.model !== "string" ||
    !selection.models.includes(body.model)
  ) {
    throw new Error("Unsupported selected OpenCode model");
  }
  const canonical = new TextEncoder().encode(JSON.stringify(body));
  if (canonical.byteLength > limits.requestBytes)
    throw new Error("Canonical model request limit");
  const url = {
    "anthropic.messages": "https://api.anthropic.com/v1/messages",
    "anthropic.betaMessages": "https://api.anthropic.com/v1/messages?beta=true",
    "openai.responses": "https://api.openai.com/v1/responses",
    "codex.responses": "https://chatgpt.com/backend-api/codex/responses",
  }[request.operation];
  return { url, body: canonical };
}

export function validateOperation(
  request: AuthRequest,
  selection: {
    provider: SupportedProvider;
    method: SupportedMethod;
    models: readonly string[];
  },
) {
  return canonicalOperation(request, selection).url;
}
