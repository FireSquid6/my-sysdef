import { dirname } from "node:path";
import { anthropicKeyPlaceholder, createModelForwarder, type ModelPolicy, type ModelRequest } from "./transport.ts";
export { anthropicKeyPlaceholder } from "./transport.ts";
import type { NativeAuthOptions, NativeAuthPlan } from "./native-auth.ts";

const keyOperations = new Set(["anthropic.messages", "anthropic.betaMessages"]);
export const claudeAuthOverrides = [
  "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "ANTHROPIC_UNIX_SOCKET", "ANTHROPIC_PROFILE",
  "CLAUDE_CODE_HOST_CREDS_FILE", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH", "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH",
] as const;
export function usesClaudeCloudSelection(): boolean {
  return ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_GATEWAY"].some(name => /^(1|true|yes|on)$/i.test(process.env[name]?.trim() ?? ""))
    || Boolean(process.env.ANTHROPIC_FEDERATION_RULE_ID && process.env.ANTHROPIC_IDENTITY_TOKEN_FILE
      && process.env.ANTHROPIC_ORGANIZATION_ID);
}

export function hasCustomAnthropicEndpoint(): boolean {
  const base = process.env.ANTHROPIC_BASE_URL;
  return Boolean(base && base.replace(/\/+$/, "") !== "https://api.anthropic.com");
}

export function isLiteralAnthropicKey(key: unknown): key is string {
  return typeof key === "string" && key.length > 0 && key.length <= 8192
    && !/[^\x21-\x7e]/.test(key) && !key.startsWith("!")
    && !key.includes("$") && !key.includes("sk-ant-oat");
}

function existingKey(): string {
  if (hasCustomAnthropicEndpoint()) {
    throw new Error("Custom Anthropic endpoints are not supported by the fixed native API-key route");
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (!isLiteralAnthropicKey(key)) {
    throw new Error("Existing ANTHROPIC_API_KEY must be a nonempty literal API key, not an OAuth token");
  }
  return key;
}

/** Operator-selected source only; never a fallback after native OAuth failure. */
export function validateAnthropicEnvKey(client: "pi" | "claude"): void {
  existingKey();
  const overrides = client === "pi"
    ? ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN"]
    : claudeAuthOverrides;
  if (overrides.some(name => Boolean(process.env[name]))) {
    throw new Error("Ambiguous native auth environment; selected API-key source conflicts with another native auth source");
  }
  if (client === "claude" && usesClaudeCloudSelection()) {
    throw new Error("Cloud-provider auth is not the selected first-party Anthropic API-key source");
  }
}

/** No environment values are read here; this plan can be serialized without exposing the host key. */
export function planAnthropicEnvKey(options: NativeAuthOptions): NativeAuthPlan {
  if (!["pi", "claude"].includes(options.client) || options.provider !== "anthropic") {
    throw new Error("Existing Anthropic environment API keys are supported only for Pi/Claude Anthropic routes");
  }
  return {
    authSource: "anthropic_api_key_env", authType: "uninspected", credentialSchemaVerified: false,
    enforcementRequired: "host-env-key-injection", authMounts: [],
    protectedPaths: [options.authRoot, options.originalAuthPath, dirname(options.originalAuthPath)],
    policy: { operations: ["anthropic.messages", "anthropic.betaMessages"],
      models: [...options.allowedModels], maxConcurrent: 2 },
    clientEnv: { ANTHROPIC_API_KEY: anthropicKeyPlaceholder }, outsideEnv: {},
    warnings: [
      "Requires the existing host ANTHROPIC_API_KEY; no new key or login is created and no OAuth fallback is performed.",
      "The native client gets an unusable API-key placeholder; only the host fixed-route signer sees the real key.",
      "Private native auth state must not contain a competing stored credential; helpers and other auth environments are unsupported.",
    ],
  };
}

/** Host-only closure; do not serialize it or invoke it in the native guest. */
export function createAnthropicEnvForwarder(
  policy: ModelPolicy, upstream?: (url: string, init: RequestInit) => Promise<Response>,
): (request: ModelRequest) => Promise<Response> {
  if (!policy.operations.length || policy.operations.some(operation => !keyOperations.has(operation))) {
    throw new Error("Environment API-key signer accepts only fixed Anthropic inference operations");
  }
  const key = existingKey();
  const forward = createModelForwarder(policy, upstream);
  return async request => {
    const headers = new Headers(request.headers);
    headers.delete("authorization");
    headers.delete("x-api-key");
    headers.set("x-api-key", key);
    return forward({ ...request, headers: Object.fromEntries(headers) });
  };
}
