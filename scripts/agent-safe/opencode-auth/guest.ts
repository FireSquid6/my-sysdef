import { mkdir, lstat, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Credential } from "@opencode/core/credential";
import { Integration } from "@opencode/core/integration";
import { Global } from "@opencode/util/global";
import { Effect, Logger } from "effect";
import { coreLayer } from "./core.ts";
import {
  supportedMethods,
  type SupportedMethod,
  type SupportedProvider,
} from "./protocol.ts";

// New, unmounted launcher-private subtree only. Never parse a guest-writable DB
// on resume; retain this nonsecret transport binding with its session association.
export async function prepareGuestAuth(input: {
  directory: string;
  provider: SupportedProvider;
  method: SupportedMethod;
  scopeToken: string;
}) {
  if (
    resolve(input.directory) !== input.directory ||
    !/^[a-zA-Z0-9_-]{16,128}$/.test(input.scopeToken) ||
    !supportedMethods.includes(input.method) ||
    !["openai", "anthropic"].includes(input.provider) ||
    (input.provider === "anthropic" && input.method !== "key")
  )
    throw new Error("Unsupported private guest auth binding");
  const parent = dirname(input.directory);
  const info = await lstat(parent);
  if (
    (await realpath(parent)) !== parent ||
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o022
  ) {
    throw new Error(
      "Guest auth parent must be canonical, private and launcher-owned",
    );
  }
  await mkdir(input.directory, { mode: 0o700 });
  const roots = Global.make({
    home: join(input.directory, "home"),
    data: join(input.directory, "data/opencode"),
    state: join(input.directory, "state/opencode"),
    config: join(input.directory, "config/opencode"),
    cache: join(input.directory, "cache/opencode"),
    tmp: join(input.directory, "tmp"),
    bin: join(input.directory, "cache/opencode/bin"),
    log: join(input.directory, "data/opencode/log"),
    repos: join(input.directory, "data/opencode/repos"),
  });
  const database = join(roots.data, "opencode.db");
  try {
    await mkdir(roots.data, { recursive: true, mode: 0o700 });
    await mkdir(roots.home, { mode: 0o700 });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const credentials = yield* Credential.Service;
          yield* credentials.create({
            id: Credential.ID.make("cred_agent_safe_transport"),
            integrationID: Integration.ID.make(input.provider),
            label: "agent-safe scoped transport",
            value:
              input.method === "key"
                ? Credential.Key.make({ type: "key", key: input.scopeToken })
                : Credential.OAuth.make({
                    type: "oauth",
                    methodID: Integration.MethodID.make(input.method),
                    access: input.scopeToken,
                    refresh: "agent-safe-never-refresh",
                    expires: Number.MAX_SAFE_INTEGER,
                  }),
          });
        }),
      ).pipe(
        Effect.provide(coreLayer(roots, database)),
        Effect.provide(Logger.layer([])),
      ),
    );
    return { roots, database };
  } catch {
    await rm(input.directory, { recursive: true, force: true });
    throw new Error("Private guest authentication initialization failed");
  }
}
