import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  lstat,
  realpath,
} from "node:fs/promises";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { zstdDecompressSync } from "node:zlib";
import { limits } from "./protocol.ts";
import { Credential } from "@opencode/core/credential";
import { Integration } from "@opencode/core/integration";
import { Global } from "@opencode/util/global";
import { FSUtil } from "@opencode/util/fs-util";
import { Effect, Layer, Logger } from "effect";
import {
  coreLayer,
  registerNativeOAuth,
  type SupportedMethod,
} from "./core.ts";
import {
  createAuthWorker,
  inspectSelectedAuth,
  validateOperation,
  type AuthRequest,
} from "./worker.ts";

const credentialID = "cred_agent_safe_selected";
const unrelatedID = "cred_agent_safe_unrelated";
const emit = (event: string) => process.stdout.write(`${event}\n`);

function roots(directory: string): Global.Interface {
  return Global.make(
    Object.fromEntries(
      [
        "home",
        "data",
        "cache",
        "config",
        "state",
        "tmp",
        "bin",
        "log",
        "repos",
      ].map((name) => [name, join(directory, name)]),
    ),
  );
}

async function child(role: string, directory: string, method: SupportedMethod) {
  const owner = await lstat(directory);
  if (
    !/^(agent-safe-oc-auth-|agent-safe-oc-bounded-)/.test(
      basename(directory),
    ) ||
    (await realpath(directory)) !== directory ||
    !owner.isDirectory() ||
    owner.uid !== process.getuid!() ||
    (owner.mode & 0o777) !== 0o700
  )
    throw new Error("Generated private fixture root required");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let begin!: () => void;
  const beginSignal = new Promise<void>((resolve) => {
    begin = resolve;
  });
  let cancel!: () => void;
  const cancelSignal = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    if (line === "release") release();
    if (line === "cancel") cancel();
    if (line === "start") begin();
  });
  globalThis.fetch = Object.assign(
    async (url: URL | RequestInfo, init?: RequestInit) => {
      const sharing = method === "chatgpt-token-sharing";
      if (role === "holder" || role === "cancel-holder") {
        assert.equal((init as RequestInit & { proxy: boolean }).proxy, false);
        assert.equal(init?.redirect, "error");
        assert.equal(
          new Headers(init?.headers).get("user-agent"),
          "opencode/latest/2.2.5/cli",
        );
      }
      assert.equal(
        String(url),
        sharing
          ? "https://auth.openai.com/api/accounts/oauth/token"
          : "https://auth.openai.com/oauth/token",
      );
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "fixture-one-use-refresh");
      assert.equal(
        form.get("client_id"),
        sharing ? "fixture-registered-client" : "app_EMoamEEZ73f0CkXaXp7hrann",
      );
      if (sharing)
        assert.equal(form.get("resource"), "https://api.openai.com/v1");
      await writeFile(join(directory, "refresh-once"), "consumed", {
        flag: "wx",
        mode: 0o600,
      });
      emit("refresh-entered");
      await gate;
      return Response.json({
        access_token: "fixture-new-access",
        refresh_token: "fixture-rotated-refresh",
        expires_in: 1_000_000_000_000, // Keep fixture reuse independent of wall-clock delays.
        id_token: `${Buffer.from("{}").toString("base64url")}.${Buffer.from("{}").toString("base64url")}.fixture`,
      });
    },
    {
      preconnect: () => {
        throw new Error("Fixture preconnect denied");
      },
    },
  );
  if (role === "holder" || role === "cancel-holder") {
    let heldCanceled = false;
    const worker = await createAuthWorker(
      {
        roots: roots(directory),
        database: join(directory, "data", "opencode.db"),
        credentialID,
        provider: "openai",
        method,
        models: ["fixture-model"],
        sessionID: "fixture-fixed-session",
      },
      async (url, init) => {
        assert.equal(
          String(url),
          method === "chatgpt-token-sharing"
            ? "https://api.openai.com/v1/responses"
            : "https://chatgpt.com/backend-api/codex/responses",
        );
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("authorization"), "Bearer fixture-new-access");
        assert.equal(headers.get("session-id"), "fixture-fixed-session");
        assert.equal(
          headers.get("chatgpt-account-id"),
          method === "chatgpt-token-sharing" ? null : "fixture-account",
        );
        assert.equal(headers.get("content-encoding"), "zstd");
        const body = JSON.parse(
          zstdDecompressSync(new Uint8Array(init.body as Uint8Array)).toString(
            "utf8",
          ),
        );
        assert.equal(body.model, "fixture-model");
        if (body.fixtureResponse === "oversized")
          return new Response(
            new ReadableStream({
              start(output) {
                output.enqueue(new Uint8Array(limits.responseBytes + 1));
                output.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        if (body.fixtureResponse === "held")
          return new Response(
            new ReadableStream({
              cancel() {
                heldCanceled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        return new Response("data: [DONE]\\n\\n", {
          headers: {
            "content-type": "text/event-stream",
            "set-cookie": "must-not-cross",
          },
        });
      },
    );
    try {
      const request: AuthRequest = {
        operation:
          method === "chatgpt-token-sharing"
            ? "openai.responses"
            : "codex.responses",
        body: new TextEncoder().encode('{"model":"fixture-model","input":[]}'),
        signal: new AbortController().signal,
      };
      for (const operation of [
        "credential.list",
        "credential.resolve",
        "refresh",
        "session.create",
        "shell",
        "https://evil.invalid",
        "__proto__",
      ]) {
        await assert.rejects(
          worker.request({
            ...request,
            operation: operation as AuthRequest["operation"],
          }),
        );
      }
      await assert.rejects(
        worker.request({ ...request, path: "/tmp/forbidden" } as AuthRequest),
      );
      emit("ready");
      await beginSignal;
      const originalBody = Uint8Array.from(request.body);
      const pending = worker.request(request);
      request.body.fill(0);
      await assert.rejects(worker.request({ ...request, body: originalBody }));
      if (role === "cancel-holder") {
        await cancelSignal;
        const closing = worker.close();
        await assert.rejects(pending);
        emit("close-waiting");
        await closing;
        emit("complete");
        return;
      }
      const response = await pending;
      request.body = originalBody;
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal(await response.text(), "data: [DONE]\\n\\n");
      const oversized = await worker.request({
        ...request,
        body: new TextEncoder().encode(
          '{"model":"fixture-model","fixtureResponse":"oversized"}',
        ),
      });
      await assert.rejects(oversized.text());
      await worker.request({
        ...request,
        body: new TextEncoder().encode(
          '{"model":"fixture-model","fixtureResponse":"held"}',
        ),
      });
      await worker.close();
      assert.equal(heldCanceled, true);
      await assert.rejects(worker.request(request));
      emit("complete");
    } finally {
      await worker.close();
      input.close();
    }
    return;
  }
  const observedFilesystem = FSUtil.node.mapLayer((layer) =>
    Layer.effect(
      FSUtil.Service,
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service;
        return FSUtil.Service.of({
          ...fs,
          makeDirectory: (path, options) =>
            fs.makeDirectory(path, options).pipe(
              Effect.tapError((error) => {
                if (
                  role === "contender" &&
                  String(path).endsWith(".lock") &&
                  error.reason._tag === "AlreadyExists"
                ) {
                  emit("lock-contended");
                }
                return Effect.void;
              }),
            ),
        });
      }),
    ).pipe(Layer.provide(layer)),
  );
  const program = Effect.gen(function* () {
    const credentials = yield* Credential.Service;
    if (role === "init-anthropic-key" || role === "init-openai-key") {
      assert.equal(method, "key");
      const provider = role === "init-anthropic-key" ? "anthropic" : "openai";
      yield* credentials.create({
        id: Credential.ID.make(credentialID),
        integrationID: Integration.ID.make(provider),
        value: Credential.Key.make({
          type: "key",
          key: `fixture-native-${provider}-key`,
        }),
      });
      yield* credentials.create({
        id: Credential.ID.make(unrelatedID),
        integrationID: Integration.ID.make("unrelated"),
        value: Credential.Key.make({
          type: "key",
          key: "fixture-unrelated-secret",
        }),
      });
      return;
    }
    if (role === "init") {
      yield* credentials.create({
        id: Credential.ID.make(credentialID),
        integrationID: Integration.ID.make("openai"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make(method),
          access: "fixture-expired-access",
          refresh: "fixture-one-use-refresh",
          expires: 1,
          metadata:
            method === "chatgpt-token-sharing"
              ? {
                  clientID: "fixture-registered-client",
                  scopes: ["chatgpt.tokens.use.direct"],
                }
              : { accountID: "fixture-account" },
        }),
      });
      yield* credentials.create({
        id: Credential.ID.make(unrelatedID),
        integrationID: Integration.ID.make("unrelated"),
        value: Credential.Key.make({
          type: "key",
          key: "fixture-unrelated-secret",
        }),
      });
      return;
    }
    yield* registerNativeOAuth;
    if (role === "verify") {
      const unrelated = yield* credentials.get(Credential.ID.make(unrelatedID));
      assert.equal(unrelated?.value.type, "key");
      assert.equal(
        unrelated?.value.type === "key" && unrelated.value.key,
        "fixture-unrelated-secret",
      );
    }
    // Outside caller uses the official public resolver directly, not worker code.
    const integration = yield* Integration.Service;
    const connection = yield* integration.connection.active(
      Integration.ID.make("openai"),
    );
    assert.ok(connection);
    if (role === "contender") {
      emit("ready");
      yield* Effect.promise(() => beginSignal);
    }
    const value = yield* integration.connection.resolve(connection);
    assert.ok(value && value.type === "oauth");
    assert.equal(value.access, "fixture-new-access");
    assert.equal(value.refresh, "fixture-rotated-refresh");
    if (method === "chatgpt-token-sharing")
      assert.equal(value.metadata?.clientID, "fixture-registered-client");
    else assert.equal(value.metadata?.accountID, "fixture-account");
    const saved = yield* credentials.get(Credential.ID.make(credentialID));
    assert.deepEqual(saved?.value, value);
  });
  try {
    await Effect.runPromise(
      Effect.scoped(program).pipe(
        Effect.provide(
          coreLayer(roots(directory), join(directory, "data", "opencode.db"), [
            FSUtil.node.replace(observedFilesystem),
          ]),
        ),
        Effect.provide(Logger.layer([])),
      ),
    );
    emit("complete");
  } finally {
    input.close();
  }
}

function start(role: string, directory: string, method: SupportedMethod) {
  const process = Bun.spawn(
    [Bun.argv[0]!, import.meta.path, "--child", role, directory, method],
    {
      env: {
        PATH: "",
        HOME: join(directory, "home"),
        XDG_DATA_HOME: join(directory, "xdg-data"),
        XDG_STATE_HOME: join(directory, "xdg-state"),
        XDG_CONFIG_HOME: join(directory, "xdg-config"),
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const lines = createInterface({
    input: require("node:stream").Readable.fromWeb(process.stdout),
  });
  const events = new Set<string>();
  const waiting = new Map<string, (() => void)[]>();
  lines.on("line", (line) => {
    events.add(line);
    waiting.get(line)?.forEach((resolve) => resolve());
    waiting.delete(line);
  });
  const exited = process.exited.then(async (code) => {
    const stderr = await new Response(process.stderr).text();
    if (code !== 0)
      throw new Error(`official core fixture role failed: ${role}; ${stderr}`);
    assert.equal(
      stderr,
      "",
      "fixture must not log credentials or native diagnostic errors",
    );
  });
  // Unexpected child exit rejects a handshake, rather than hanging indefinitely.
  const wait = (event: string) =>
    events.has(event)
      ? Promise.resolve()
      : Promise.race([
          new Promise<void>((resolve) =>
            waiting.set(event, [...(waiting.get(event) ?? []), resolve]),
          ),
          exited.then(() => {
            if (!events.has(event))
              throw new Error(`Missing fixture event: ${event}`);
          }),
        ]);
  return { process, wait, exited };
}

async function testStoredKeys() {
  const directory = await mkdtemp(join(tmpdir(), "agent-safe-oc-keys-"));
  const paths = roots(directory);
  const database = join(directory, "data", "opencode.db");
  await mkdir(paths.data, { recursive: true });
  try {
    for (const provider of ["openai", "anthropic"] as const) {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const credentials = yield* Credential.Service;
            yield* credentials.create({
              integrationID: Integration.ID.make(provider),
              value: Credential.Key.make({
                type: "key",
                key: "fixture-native-selected-key",
              }),
            });
          }),
        ).pipe(
          Effect.provide(coreLayer(paths, database)),
          Effect.provide(Logger.layer([])),
        ),
      );
      const selected = await inspectSelectedAuth({
        roots: paths,
        database,
        provider,
      });
      assert.equal(selected.method, "key");
      assert.deepEqual(Object.keys(selected).sort(), [
        "credentialID",
        "method",
      ]);
      const worker = await createAuthWorker(
        {
          roots: paths,
          database,
          provider,
          ...selected,
          models: ["fixture-model"],
          sessionID: "fixture-key-session",
        },
        async (url, init) => {
          assert.equal(
            url,
            provider === "anthropic"
              ? "https://api.anthropic.com/v1/messages"
              : "https://api.openai.com/v1/responses",
          );
          const headers = new Headers(init.headers);
          assert.equal(
            headers.get(
              provider === "anthropic" ? "x-api-key" : "authorization",
            ),
            provider === "anthropic"
              ? "fixture-native-selected-key"
              : "Bearer fixture-native-selected-key",
          );
          return new Response("data: [DONE]\\n\\n", {
            headers: { "content-type": "text/event-stream" },
          });
        },
      );
      try {
        const response = await worker.request({
          operation:
            provider === "anthropic"
              ? "anthropic.messages"
              : "openai.responses",
          body: new TextEncoder().encode('{"model":"fixture-model"}'),
          signal: new AbortController().signal,
        });
        await response.text();
      } finally {
        await worker.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function run(method: SupportedMethod, cancelDuringRefresh = false) {
  const directory = await mkdtemp(join(tmpdir(), "agent-safe-oc-auth-"));
  const children: ReturnType<typeof start>[] = [];
  try {
    await mkdir(join(directory, "data"), { recursive: true });
    await mkdir(join(directory, "config"), { recursive: true });
    await writeFile(
      join(directory, "config", "opencode.json"),
      JSON.stringify({
        plugins: [`file://${join(directory, "config/must-not-execute.ts")}`],
      }),
    );
    await writeFile(
      join(directory, "config", "must-not-execute.ts"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(join(directory, "discovery-executed"))}, "executed"); export default async () => ({});`,
    );
    const init = start("init", directory, method);
    children.push(init);
    await init.exited;
    const holder = start(
      cancelDuringRefresh ? "cancel-holder" : "holder",
      directory,
      method,
    );
    children.push(holder);
    await holder.wait("ready");
    const contender = start("contender", directory, method);
    children.push(contender);
    await contender.wait("ready");
    holder.process.stdin.write("start\n");
    await holder.process.stdin.flush();
    await holder.wait("refresh-entered");
    contender.process.stdin.write("start\n");
    await contender.process.stdin.flush();
    await contender.wait("lock-contended");
    if (cancelDuringRefresh) {
      holder.process.stdin.write("cancel\n");
      await holder.process.stdin.flush();
      await holder.wait("close-waiting");
    }
    holder.process.stdin.write("release\n");
    await holder.process.stdin.flush();
    await Promise.all([holder.exited, contender.exited]);
    const verify = start("verify", directory, method);
    children.push(verify);
    await verify.exited;
    assert.equal(
      await Bun.file(join(directory, "discovery-executed")).exists(),
      false,
    );
    assert.equal(
      await readFile(join(directory, "refresh-once"), "utf8"),
      "consumed",
    );
    return {
      method,
      processes: 4,
      refreshes: 1,
      persisted: true,
      crossprocessContention: true,
    };
  } finally {
    for (const child of children) {
      child.process.kill();
      await child.process.exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  if (Bun.argv[2] === "--child") {
    await child(Bun.argv[3]!, Bun.argv[4]!, Bun.argv[5] as SupportedMethod);
  } else if (Bun.argv.length === 2) {
    const results = [];
    const cancelledRefreshes = [];
    for (const method of [
      "chatgpt-browser",
      "chatgpt-headless",
      "chatgpt-token-sharing",
    ] as const) {
      const valid: AuthRequest = {
        operation:
          method === "chatgpt-token-sharing"
            ? "openai.responses"
            : "codex.responses",
        body: new TextEncoder().encode('{"model":"fixture-model"}'),
        signal: new AbortController().signal,
      };
      assert.throws(() =>
        validateOperation(
          { ...valid, body: new TextEncoder().encode('{"model":"other"}') },
          { provider: "openai", method, models: ["fixture-model"] },
        ),
      );
      assert.throws(() =>
        validateOperation(
          {
            ...valid,
            operation:
              method === "chatgpt-token-sharing"
                ? "codex.responses"
                : "openai.responses",
          },
          { provider: "openai", method, models: ["fixture-model"] },
        ),
      );
      results.push(await run(method));
      await run(method, true);
      cancelledRefreshes.push(method);
    }
    await testStoredKeys();
    console.log(
      JSON.stringify({
        fixtureOnly: true,
        results,
        cancelledRefreshes,
        storedKeys: ["openai", "anthropic"],
      }),
    );
  } else throw new Error("Unsupported fixture invocation");
} catch (error) {
  process.stderr.write(
    `OpenCode auth fixture failed: ${error instanceof Error ? error.name : typeof error} (details suppressed)\n`,
  );
  if (error instanceof Error) {
    for (const frame of error.stack
      ?.split("\n")
      .filter((line) => /^\s+at /.test(line)) ?? [])
      process.stderr.write(`${frame}\n`);
  }
  process.exit(1);
}
