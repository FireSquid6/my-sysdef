import { createHash } from "node:crypto";
import type { ModelRequest, NativeAuthForwarder } from "./transport.ts";

export interface NativeRefreshSource {
  client: "pi" | "claude";
  provider: "anthropic" | "openai-codex";
}
export interface NativeRefreshReceipt {
  access: string;
  refresh: string;
  expiresInMs: number;
  earlyExpiryMs: number;
  refreshExpiresInMs?: number;
}
export interface NativeInferenceBinding {
  headers: Record<string, string>;
  scopes?: readonly string[];
}
/** Private host capability; never serialize it or pass its RPC descriptors to a guest. */
export interface NativeAuthTransactions {
  getInferenceBinding(): Promise<NativeInferenceBinding>;
  beginRefresh(oldRefreshSha256: string, requestedScope?: string): Promise<string>;
  commitReceipt(nonce: string, receipt: NativeRefreshReceipt): Promise<void>;
  cancelReceipt(nonce: string): Promise<void>;
}

const refreshResponseLimit = 64 * 1024;
function token(value: unknown): string {
  if (typeof value !== "string" || !value || /[^\x21-\x7e]/.test(value)
    || value.length > refreshResponseLimit) throw new Error("Unsupported native refresh token response");
  return value;
}
function duration(value: unknown): number {
  if (typeof value !== "number" || value < 0 || !Number.isSafeInteger(value * 1000)) {
    throw new Error("Unsupported native refresh expiry response");
  }
  return value * 1000;
}

/** Actual trusted upstream response only; native SDKs derive absolute expiry later from their own clock. */
export async function readNativeRefreshResponse(
  source: NativeRefreshSource, response: Response, previousRefresh: string, scopes?: readonly string[],
): Promise<{ body: Uint8Array; receipt: NativeRefreshReceipt }> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Native refresh did not succeed");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > refreshResponseLimit) throw new Error("Refresh response exceeds limit");
      chunks.push(next.value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Invalid refresh object");
    }
    const fields = data as Record<string, unknown>;
    if (source.client === "claude") {
      const actualScopes = typeof fields.scope === "string" ? fields.scope.split(" ").filter(Boolean) : [];
      if (!scopes || JSON.stringify(actualScopes) !== JSON.stringify(scopes)) {
        throw new Error("Native scopes changed");
      }
    }
    const refreshed = source.client === "claude" && fields.refresh_token === undefined
      ? previousRefresh : fields.refresh_token;
    const receipt: NativeRefreshReceipt = {
      access: token(fields.access_token),
      refresh: token(refreshed),
      expiresInMs: duration(fields.expires_in),
      earlyExpiryMs: source.client === "pi" && source.provider === "anthropic" ? 300_000 : 0,
    };
    if (source.client === "claude" && typeof fields.refresh_token_expires_in === "number") {
      receipt.refreshExpiresInMs = duration(fields.refresh_token_expires_in);
    }
    return { body, receipt };
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new Error("Native refresh response refused");
  } finally { reader.releaseLock(); }
}

const authHeaders = new Set(["authorization", "x-api-key", "chatgpt-account-id"]);
function withoutGuestAuth(request: ModelRequest): Headers {
  const headers = new Headers(request.headers);
  for (const name of authHeaders) headers.delete(name);
  return headers;
}
async function bindInference(
  request: ModelRequest, source: NativeRefreshSource, handle: NativeAuthTransactions,
): Promise<Headers> {
  const headers = withoutGuestAuth(request);
  const binding = await handle.getInferenceBinding();
  for (const [name, value] of Object.entries(binding.headers)) {
    if (!authHeaders.has(name) || headers.has(name) || !value) {
      throw new Error("Invalid native inference binding");
    }
    headers.set(name, value);
  }
  const bearer = headers.get("authorization");
  const apiKey = headers.get("x-api-key");
  if (source.provider === "openai-codex") {
    if (!bearer?.startsWith("Bearer ") || apiKey || !headers.get("chatgpt-account-id")) {
      throw new Error("Invalid Codex binding");
    }
  } else if (Boolean(bearer) === Boolean(apiKey) || headers.has("chatgpt-account-id")
    || (bearer && !bearer.startsWith("Bearer "))) throw new Error("Invalid Anthropic binding");
  return headers;
}

export function createNativeAuthForwarder(
  source: NativeRefreshSource, handle: NativeAuthTransactions,
): NativeAuthForwarder {
  if (source.client === "claude" && source.provider !== "anthropic") {
    throw new Error("Unsupported native auth source");
  }
  const snapshot = { ...source };
  return async (request, send) => {
    const family = snapshot.provider === "anthropic" ? "anthropic." : "codex.";
    if (!request.operation.startsWith(family)) throw new Error("Native auth operation mismatch");
    if (!request.operation.endsWith(".refresh")) {
      return send(await bindInference(request, snapshot, handle), request.body);
    }
    const fields = snapshot.provider === "anthropic"
      ? JSON.parse(new TextDecoder().decode(request.body)) as Record<string, unknown>
      : Object.fromEntries(new URLSearchParams(new TextDecoder().decode(request.body)));
    const previous = token(fields.refresh_token);
    if (snapshot.client === "pi" && Object.hasOwn(fields, "scope")) {
      throw new Error("Pi refresh scope mismatch");
    }
    const scope = typeof fields.scope === "string" ? fields.scope : undefined;
    if (snapshot.client === "claude" && !scope) throw new Error("Claude refresh scope mismatch");
    const nonce = await handle.beginRefresh(createHash("sha256").update(previous).digest("hex"), scope);
    let committed = false;
    try {
      const response = await send(withoutGuestAuth(request), request.body);
      if (response.status !== 200) return response;
      const normalized = await readNativeRefreshResponse(snapshot, response, previous, scope?.split(" "));
      await handle.commitReceipt(nonce, normalized.receipt);
      committed = true;
      return new Response(new Uint8Array(normalized.body), {
        status: response.status, headers: response.headers,
      });
    } finally {
      if (!committed) await handle.cancelReceipt(nonce);
    }
  };
}
