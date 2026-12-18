import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import type { ModelPolicy } from "./transport.ts";
import {
  planAnthropicEnvKey, validateAnthropicEnvKey, claudeAuthOverrides,
  usesClaudeCloudSelection, hasCustomAnthropicEndpoint, isLiteralAnthropicKey,
} from "./env-key.ts";

export interface NativeAuthOptions {
  client: "pi" | "claude" | "opencode";
  authSource?: "native_store" | "anthropic_api_key_env";
  version: string;
  provider: string;
  model: string;
  allowedModels: string[];
  authRoot: string;
  originalAuthPath: string;
  claudeOutsideEnvConfirmed?: boolean;
}

async function checkedDirectory(path: string, privateMode = true): Promise<void> {
  const info = await lstat(path);
  const forbidden = privateMode ? 0o077 : 0o022;
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & forbidden)
    || await realpath(path) !== path) throw new Error("Auth directory must be canonical, user-owned and private");
}

async function checkEntries(directory: string, allowed: string[]): Promise<void> {
  for (const name of await readdir(directory)) {
    if (!allowed.includes(name)) throw new Error("Unrelated state in auth-only directory");
    if (name.endsWith(".lock")) {
      const path = join(directory, name);
      const info = await lstat(path);
      // Native lock mkdir follows umask; the enclosing auth root is already private.
      if (!info.isDirectory() || info.uid !== process.getuid!() || await realpath(path) !== path) {
        throw new Error("Auth lock must be an owned canonical directory");
      }
    }
  }
}

async function credentialMetadata(path: string): Promise<Record<string, unknown>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid!() || info.nlink !== 1
      || (info.mode & 0o077) || !(info.mode & 0o400)) throw new Error("Auth file must be private, readable and user-owned");
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead === buffer.length) throw new Error("Auth file exceeds inspection limit");
    let value: unknown;
    try { value = JSON.parse(buffer.toString("utf8", 0, bytesRead).replace(/^\uFEFF/, "")); }
    catch { throw new Error("Invalid auth store JSON"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid auth store object");
    return value as Record<string, unknown>;
  } finally { await file.close(); }
}

export interface NativeAuthPlan {
  authSource: "native_store" | "anthropic_api_key_env";
  authType: "uninspected" | "oauth" | "api_key";
  credentialSchemaVerified: boolean;
  policy: ModelPolicy;
  authMounts: [];
  protectedPaths: string[];
  enforcementRequired: "mediated-authfs" | "host-env-key-injection";
  authFs?: {
    client: "pi" | "claude"; sourceAuthPath: string; provider: "anthropic" | "openai-codex";
    canonicalMountPath: string; fileName: string; authType?: "oauth" | "api_key";
  };
  clientEnv: Record<string, string>;
  outsideEnv: Record<string, string>;
  privateAuthLink?: { name: "auth.json"; target: string };
  warnings: string[];
}

export function nativeAuthPaths(accountHome: string, client: "pi" | "claude") {
  if (!isAbsolute(accountHome)) throw new Error("Expected trusted absolute account home");
  return {
    authRoot: join(accountHome, ".local/share/agent-safe/auth", client),
    originalAuthPath: client === "pi"
      ? join(accountHome, ".pi/agent/auth.json") : join(accountHome, ".claude/.credentials.json"),
  };
}

async function canonicalAuthPath(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new Error("Dangling auth aliases require operator repair");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parent = dirname(path);
  if (parent === path) throw new Error("Auth source has no resolvable ancestor");
  return join(await canonicalAuthPath(parent), basename(path));
}

async function protectedBackingPaths(options: NativeAuthOptions, canonical?: string): Promise<string[]> {
  const root = await canonicalAuthPath(options.authRoot);
  canonical ??= await canonicalAuthPath(options.originalAuthPath);
  return [...new Set([options.authRoot, root, options.originalAuthPath, dirname(options.originalAuthPath),
    canonical, dirname(canonical)])];
}

/** Filesystem metadata only: suitable for doctor, never opens credential contents. */
export async function inspectNativeAuth(options: NativeAuthOptions): Promise<NativeAuthPlan> {
  options = { ...options, allowedModels: [...options.allowedModels], authSource: options.authSource ?? "native_store" };
  if (!["native_store", "anthropic_api_key_env"].includes(options.authSource!)) throw new Error("Unsupported auth source");
  if (options.client === "opencode") throw new Error("OpenCode native auth requires the separately validated official-core worker");
  const expectedVersion = options.client === "pi" ? "1.10.0" : "2.1.232";
  if (options.version !== expectedVersion) throw new Error("Native auth adapter version not supported");
  if (!options.allowedModels.length || options.allowedModels.length > 128
    || options.allowedModels.some(model => typeof model !== "string" || !model || model.length > 256)
    || !options.allowedModels.includes(options.model)) throw new Error("Model must be in the trusted exact allowlist");
  const codex = options.provider === "openai-codex";
  if (options.provider !== "anthropic" && !(options.client === "pi" && codex)) {
    throw new Error("Provider has no validated native auth/network adapter");
  }
  if (!isAbsolute(options.authRoot) || !isAbsolute(options.originalAuthPath)) {
    throw new Error("Auth root and original auth path must be absolute");
  }
  if (options.authSource === "anthropic_api_key_env") {
    return { ...planAnthropicEnvKey(options), protectedPaths: await protectedBackingPaths(options) };
  }
  await checkedDirectory(dirname(options.originalAuthPath), false);
  const claude = options.client === "claude";
  const canonicalSource = await realpath(options.originalAuthPath);
  const credentialDir = claude ? join(options.authRoot, "credentials") : dirname(canonicalSource);
  if (claude) {
    await checkedDirectory(options.authRoot);
    if (!options.claudeOutsideEnvConfirmed) throw new Error("Outside Claude must explicitly use the same securestorage environment override");
    await checkEntries(options.authRoot, ["credentials", "credentials.lock"]);
    await checkedDirectory(credentialDir);
  }
  if (claude) await checkEntries(credentialDir, [".credentials.json", ".oauth_refresh.lock", ".storage-write.lock"]);
  else await checkedDirectory(credentialDir, false);
  const target = claude ? join(credentialDir, ".credentials.json") : canonicalSource;
  if (!claude && basename(target) !== "auth.json") throw new Error("Pi authfs requires canonical filename auth.json");
  const targetInfo = await lstat(target);
  if (!targetInfo.isFile() || targetInfo.uid !== process.getuid!() || targetInfo.nlink !== 1
    || (targetInfo.mode & 0o077) || !(targetInfo.mode & 0o400)) {
    throw new Error("Auth file must be private, readable and user-owned");
  }
  const original = await lstat(options.originalAuthPath);
  if (original.uid !== process.getuid!() || canonicalSource !== target
    || (claude && !original.isSymbolicLink()) || (!claude && !original.isFile() && !original.isSymbolicLink())) {
    throw new Error("Original auth path must be the explicitly prepared alias to this auth-only store");
  }
  const clientEnv: Record<string, string> = claude ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: credentialDir } : {};
  return {
    authSource: "native_store", authType: "uninspected",
    credentialSchemaVerified: false, enforcementRequired: "mediated-authfs",
    policy: {
      operations: codex ? ["codex.responses", "codex.refresh"]
        : ["anthropic.messages", "anthropic.betaMessages", "anthropic.refresh"],
      models: [...options.allowedModels], maxConcurrent: 2,
    },
    authMounts: [], protectedPaths: await protectedBackingPaths(options, target),
    clientEnv, outsideEnv: { ...clientEnv },
    authFs: {
      client: claude ? "claude" : "pi", sourceAuthPath: target,
      provider: codex ? "openai-codex" : "anthropic",
      canonicalMountPath: claude ? options.authRoot : dirname(target),
      fileName: claude ? "credentials/.credentials.json" : basename(target),
    },
    ...(claude ? {} : { privateAuthLink: { name: "auth.json" as const, target } }),
    warnings: [
      "Native refresh changes affect outside login; no stale credential snapshot is used.",
      "Credential contents were not inspected; this is not an authentication or refresh proof.",
      "Native auth requires the validated selected-only authfs view; never mount raw credential files or parents.",
      ...(claude ? ["Outside Claude must preserve the recorded securestorage environment override; Claude authfs support is a separate release gate."] : []),
    ],
  };
}

async function matchesOutsidePath(candidate: string, approved: string): Promise<boolean> {
  if (!isAbsolute(candidate)) return false;
  try { return await realpath(candidate) === await realpath(approved); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate === approved;
    throw error;
  }
}

async function checkOutsideSource(options: NativeAuthOptions, plan: NativeAuthPlan): Promise<void> {
  if (options.client === "pi") {
    const directory = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    if (!isAbsolute(directory) || !await matchesOutsidePath(join(directory, "auth.json"), options.originalAuthPath)) {
      throw new Error("Outside Pi auth directory differs from the approved account auth source");
    }
    // Stored credentials own Pi providers before ambient env; do not reject a lower-priority key/token.
    return;
  }
  if (plan.authSource !== "native_store") return;
  if ([...claudeAuthOverrides, "ANTHROPIC_API_KEY"].some(name => Boolean(process.env[name]))
    || usesClaudeCloudSelection() || hasCustomAnthropicEndpoint()) {
    throw new Error("Outside Claude has a competing auth source; native-store selection is ambiguous");
  }
  const secure = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (secure !== undefined) {
    if (!await matchesOutsidePath(secure, join(options.authRoot, "credentials"))) {
      throw new Error("Outside Claude securestorage directory differs from the prepared auth source");
    }
  } else if (process.env.CLAUDE_CONFIG_DIR
    && !await matchesOutsidePath(process.env.CLAUDE_CONFIG_DIR, dirname(options.originalAuthPath))) {
    throw new Error("Outside Claude has an unsupported auth layout override");
  }
}

/** Explicit operator launch/doctor prerequisite. Returns selected schema metadata, never credential values. */
export async function resolveNativeAuth(options: NativeAuthOptions): Promise<NativeAuthPlan> {
  options = { ...options, allowedModels: [...options.allowedModels] };
  const plan = await inspectNativeAuth(options);
  await checkOutsideSource(options, plan);
  if (plan.authSource === "anthropic_api_key_env") {
    validateAnthropicEnvKey(options.client === "claude" ? "claude" : "pi");
    if (options.client === "pi") {
      let source: string | undefined;
      try { source = await realpath(options.originalAuthPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (source && Object.hasOwn(await credentialMetadata(source), options.provider)) {
        throw new Error("Pi native stored credentials take precedence; environment API-key selection is ambiguous");
      }
    }
    return { ...plan, authType: "api_key", credentialSchemaVerified: true };
  }
  const claude = options.client === "claude";
  const codex = options.provider === "openai-codex";
  const target = claude ? join(options.authRoot, "credentials", ".credentials.json") : plan.privateAuthLink!.target;
  const store = await credentialMetadata(target);
  const selected = store[claude ? "claudeAiOauth" : options.provider];
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) throw new Error("Selected native credential is absent");
  const credential = selected as Record<string, unknown>;
  const oauth = claude || credential.type === "oauth";
  if (oauth) {
    const access = credential[claude ? "accessToken" : "access"];
    const refresh = credential[claude ? "refreshToken" : "refresh"];
    const expires = credential[claude ? "expiresAt" : "expires"];
    if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh
      || typeof expires !== "number" || !Number.isFinite(expires) || expires < 0 || expires > Number.MAX_SAFE_INTEGER
      || (codex && (typeof credential.accountId !== "string" || !credential.accountId))) {
      throw new Error("Selected native OAuth schema is not supported");
    }
    if (claude && (!Array.isArray(credential.scopes) || !credential.scopes.includes("user:inference")
      || credential.scopes.length > 16 || credential.scopes.some(scope => typeof scope !== "string" || scope.length > 256)
      || (credential.clientId != null && credential.clientId !== "9d1c250a-e61b-44d9-88ed-5944d1962f5e"))) {
      throw new Error("Selected Claude OAuth source is not a supported first-party inference grant");
    }
    if (Buffer.byteLength(access) > 65_536 || Buffer.byteLength(refresh) > 65_536
      || (!claude && !codex && !access.includes("sk-ant-oat"))) {
      throw new Error("Selected native OAuth token schema is not supported");
    }
  } else if (credential.type !== "api_key" || !isLiteralAnthropicKey(credential.key)) {
    throw new Error("Command/environment/custom native credential helpers need a separate validated adapter");
  }
  if (codex && !oauth) throw new Error("Codex adapter requires native ChatGPT OAuth, not API-key substitution");
  if (oauth && !((await lstat(plan.authFs!.sourceAuthPath)).mode & 0o200)) {
    throw new Error("Native OAuth refresh requires a writable private auth store");
  }
  return {
    ...plan, authType: oauth ? "oauth" : "api_key", credentialSchemaVerified: true,
    authFs: { ...plan.authFs!, authType: oauth ? "oauth" : "api_key" },
    policy: {
      operations: codex ? ["codex.responses", "codex.refresh"]
        : oauth ? ["anthropic.messages", "anthropic.betaMessages", "anthropic.refresh"]
          : ["anthropic.messages", "anthropic.betaMessages"],
      models: [...options.allowedModels], maxConcurrent: 2,
    },
    warnings: plan.warnings.filter(warning => !warning.startsWith("Credential contents were not inspected")
      && (oauth || !warning.startsWith("Native refresh changes"))),
  };
}
