import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Credential } from "@opencode/core/credential";
import { Integration } from "@opencode/core/integration";
import { Global } from "@opencode/util/global";
import { Effect, Logger } from "effect";
import { coreLayer } from "./core.ts";
import {
  supportedOAuthMethods,
  allowedOperations,
  type AuthOperation,
  type SupportedMethod,
  type SupportedProvider,
} from "./protocol.ts";
import { createAuthWorker, prepareGuestAuth } from "./worker.ts";
import { startTlsRelay } from "../auth/tls-relay.ts";
import { createPipeForwarder } from "../auth/pipe-transport.ts";
import { zstdDecompressSync } from "node:zlib";
import { spawn } from "node:child_process";
import { Readable, type Writable } from "node:stream";

async function entrySmoke(
  identity: {
    roots: Global.Interface;
    database: string;
    provider: SupportedProvider;
  },
  directory: string,
  method: SupportedMethod,
  rejectBinding?: "id" | "method",
) {
  const binary = process.env.AGENT_SAFE_OC_FIXTURE_WORKER ?? "";
  assert.ok(
    binary?.startsWith("/nix/store/"),
    "Pinned worker executable missing",
  );
  const marker = join(directory, "startup-executed");
  const poison = join(directory, "startup.sh");
  await writeFile(poison, `printf executed > ${JSON.stringify(marker)}\n`);
  await writeFile(
    join(directory, "bunfig.toml"),
    'preload = ["./startup.ts"]\n',
  );
  await writeFile(
    join(directory, "startup.ts"),
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "executed");`,
  );
  const child = spawn(binary, [], {
    cwd: directory,
    env: {
      PATH: "",
      HOME: "/nonexistent",
      BASH_ENV: poison,
      BUN_OPTIONS: "--preload /forbidden-source",
      NODE_OPTIONS: "--require /forbidden-source",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1",
    },
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const text = async (stream: Readable) => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error("Worker diagnostic output limit");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  };
  const output = rejectBinding ? text(child.stdout!) : undefined;
  let forwarder: ReturnType<typeof createPipeForwarder> | undefined;
  const errors = text(child.stderr!);
  (child.stdio[3] as Writable).end(
    JSON.stringify({
      ...identity,
      models: ["fixture-model"],
      sessionID: "fixture-entry-session",
      scopeToken: "fixture-scoped-transport-placeholder",
      preparedNativeIdentity: true,
      guestDirectory: null,
      expectedCredentialID:
        rejectBinding === "id"
          ? "cred_wrong_binding"
          : rejectBinding
            ? "cred_selected_fixture"
            : null,
      expectedMethod:
        rejectBinding === "method"
          ? method === "key"
            ? "chatgpt-browser"
            : "key"
          : rejectBinding
            ? method
            : null,
    }),
  );
  try {
    const readiness = await text(child.stdio[4] as Readable);
    if (rejectBinding) {
      assert.equal(readiness, "");
      assert.equal(await exited, 1);
      assert.equal(await output, "");
      assert.equal(
        await errors,
        "OpenCode authentication worker unavailable\n",
      );
      return;
    }
    const ready = JSON.parse(readiness);
    assert.equal(ready.ready, true);
    assert.equal(ready.provider, identity.provider);
    assert.equal(ready.method, method);
    assert.equal(ready.credentialID, "cred_selected_fixture");
    forwarder = createPipeForwarder(
      {
        input: child.stdout!,
        write: (bytes) =>
          new Promise<void>((resolve, reject) => {
            child.stdin!.write(bytes, (error) =>
              error ? reject(error) : resolve(),
            );
          }),
      },
      {
        operations: allowedOperations({ provider: identity.provider, method }),
        models: ["fixture-model"],
        maxConcurrent: 1,
      },
    );
    const response = await forwarder.forward({
      operation: ready.operation as AuthOperation,
      body: new TextEncoder().encode('{"model":"fixture-model"}'),
      signal: new AbortController().signal,
      headers: {
        [identity.provider === "anthropic" ? "x-api-key" : "authorization"]:
          identity.provider === "anthropic" ? "wrong" : "Bearer wrong",
      },
    });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
    child.stdin!.end();
    assert.equal(await exited, 0);
    assert.equal(await errors, "");
    assert.equal(
      await Bun.file(marker).exists(),
      false,
      "Worker executed ambient startup source",
    );
  } finally {
    forwarder?.close();
    child.kill();
    await exited;
  }
}

async function databaseBytes(data: string) {
  const parts = [];
  for (const suffix of ["", "-wal"]) {
    try {
      parts.push(await readFile(join(data, `opencode.db${suffix}`)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return Buffer.concat(parts);
}

function roots(directory: string) {
  return Global.make({
    home: join(directory, "home"),
    data: join(directory, "data/opencode"),
    state: join(directory, "state/opencode"),
    config: join(directory, "config/opencode"),
    cache: join(directory, "cache/opencode"),
    tmp: join(directory, "tmp"),
    bin: join(directory, "cache/opencode/bin"),
    log: join(directory, "data/opencode/log"),
    repos: join(directory, "data/opencode/repos"),
  });
}
async function seed(
  directory: string,
  method: SupportedMethod,
  guest: boolean,
  provider: SupportedProvider,
) {
  const paths = roots(directory);
  await mkdir(paths.data, { recursive: true });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const credentials = yield* Credential.Service;
        yield* credentials.create({
          id: Credential.ID.make("cred_selected_fixture"),
          integrationID: Integration.ID.make(provider),
          value:
            method === "key"
              ? Credential.Key.make({
                  type: "key",
                  key: guest
                    ? "fixture-scoped-transport-placeholder"
                    : "fixture-expired",
                })
              : Credential.OAuth.make({
                  type: "oauth",
                  methodID: Integration.MethodID.make(method),
                  access: guest
                    ? "fixture-scoped-transport-placeholder"
                    : "fixture-expired",
                  refresh: guest
                    ? "not-a-refresh-token"
                    : "fixture-one-use-refresh",
                  expires: Number.MAX_SAFE_INTEGER,
                  metadata: guest
                    ? undefined
                    : method === "chatgpt-token-sharing"
                      ? {
                          clientID: "fixture-registered-client",
                          scopes: ["chatgpt.tokens.use.direct"],
                        }
                      : { accountID: "fixture-account" },
                }),
        });
        if (!guest)
          yield* credentials.create({
            integrationID: Integration.ID.make("unrelated"),
            value: Credential.Key.make({
              type: "key",
              key: "fixture-unrelated-secret",
            }),
          });
      }),
    ).pipe(
      Effect.provide(coreLayer(paths, join(paths.data, "opencode.db"))),
      Effect.provide(Logger.layer([])),
    ),
  );
  return paths;
}

const root = await mkdtemp(join(tmpdir(), "agent-safe-oc-native-"));
const native = process.env.AGENT_SAFE_OC_FIXTURE_NATIVE ?? "";
const openssl = process.env.AGENT_SAFE_OC_FIXTURE_OPENSSL ?? "";
assert.ok(
  native?.startsWith("/nix/store/") && openssl?.startsWith("/nix/store/"),
);
let relay: Awaited<ReturnType<typeof startTlsRelay>> | undefined;
let worker: Awaited<ReturnType<typeof createAuthWorker>> | undefined;
try {
  const key = join(root, "ca.key");
  const cert = join(root, "ca.crt");
  const certificate = Bun.spawn(
    [
      openssl,
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=agent-safe-fixture",
      "-addext",
      "subjectAltName=DNS:chatgpt.com,DNS:api.openai.com,DNS:api.anthropic.com",
    ],
    {
      env: { PATH: "", OPENSSL_CONF: "/dev/null" },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  assert.equal(await certificate.exited, 0);
  const reports = [];
  const profiles = [
    ...supportedOAuthMethods.map((method) => ({
      provider: "openai" as const,
      method,
    })),
    { provider: "openai", method: "key" },
    { provider: "anthropic", method: "key" },
  ] as const;
  for (const { provider, method } of profiles) {
    const name = `${provider}-${method}`;
    const model =
      provider === "anthropic" ? "claude-sonnet-4-6" : "gpt-6.1-sol";
    const operation =
      provider === "anthropic"
        ? "anthropic.betaMessages"
        : method === "chatgpt-token-sharing" || method === "key"
          ? "openai.responses"
          : "codex.responses";
    let refreshes = 0;
    let requests = 0;
    let nativeRequests = 0;
    let signedRequests = 0;
    let refusal = "";
    let outside = true;
    await mkdir(join(root, name), { mode: 0o700 });
    const host = await seed(join(root, name, "host"), method, false, provider);
    for (const rejectBinding of [undefined, "id", "method"] as const)
      await entrySmoke(
        { roots: host, database: join(host.data, "opencode.db"), provider },
        join(root, name),
        method,
        rejectBinding,
      );
    const guestDirectory = join(root, name, "guest");
    const guest = (
      await prepareGuestAuth({
        directory: guestDirectory,
        provider,
        method,
        scopeToken: "fixture-scoped-transport-placeholder",
      })
    ).roots;
    await assert.rejects(
      prepareGuestAuth({
        directory: guestDirectory,
        provider,
        method,
        scopeToken: "fixture-scoped-transport-placeholder",
      }),
    );
    const sharing = method === "chatgpt-token-sharing";
    globalThis.fetch = Object.assign(
      async (url: URL | RequestInfo, init?: RequestInit) => {
        assert.equal((init as RequestInit & { proxy: boolean }).proxy, false);
        assert.equal(init?.redirect, "error");
        assert.equal(
          String(url),
          sharing
            ? "https://auth.openai.com/api/accounts/oauth/token"
            : "https://auth.openai.com/oauth/token",
        );
        assert.equal(
          new URLSearchParams(String(init?.body)).get("refresh_token"),
          "fixture-one-use-refresh",
        );
        assert.equal(++refreshes, 1, "Native refresh repeated");
        return Response.json({
          access_token: "fixture-host-rotated",
          refresh_token: "fixture-host-refresh-rotated",
          expires_in: 1_000_000_000_000, // Keep fixture reuse independent of wall-clock delays.
          id_token: "e30.e30.fixture",
        });
      },
      {
        preconnect: () => {
          throw new Error("Fixture preconnect denied");
        },
      },
    );
    worker = await createAuthWorker(
      {
        roots: host,
        database: join(host.data, "opencode.db"),
        credentialID: "cred_selected_fixture",
        provider,
        method,
        models: [model],
        sessionID: "fixture-native-fixed-session",
      },
      async (url, init) => {
        signedRequests++;
        assert.equal(
          String(url),
          provider === "anthropic"
            ? "https://api.anthropic.com/v1/messages?beta=true"
            : sharing || method === "key"
              ? "https://api.openai.com/v1/responses"
              : "https://chatgpt.com/backend-api/codex/responses",
        );
        assert.equal(
          new Headers(init.headers).get(
            provider === "anthropic" ? "x-api-key" : "authorization",
          ),
          provider === "anthropic"
            ? "fixture-expired"
            : outside || method === "key"
              ? "Bearer fixture-expired"
              : "Bearer fixture-host-rotated",
        );
        if (!outside) {
          requests++;
          const body = new TextDecoder().decode(
            method === "key"
              ? new Uint8Array(init.body as Uint8Array)
              : new Uint8Array(
                  zstdDecompressSync(new Uint8Array(init.body as Uint8Array)),
                ),
          );
          assert.ok(
            !body.includes("host-transcript-must-not-cross"),
            "Host transcript entered guest request",
          );
        }
        if (provider === "anthropic") {
          const events = [
            {
              type: "message_start",
              message: {
                id: "msg_fixture",
                type: "message",
                role: "assistant",
                model,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "native-oauth-route-ok" },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
          ];
          return new Response(
            events
              .map(
                (event) =>
                  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
              )
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        const message = {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "native-oauth-route-ok",
              annotations: [],
            },
          ],
        };
        const response = {
          id: "resp_fixture",
          object: "response",
          status: "completed",
          output: [message],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        };
        const events = [
          {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...message, status: "in_progress", content: [] },
          },
          {
            type: "response.content_part.added",
            output_index: 0,
            content_index: 0,
            item_id: message.id,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            item_id: message.id,
            delta: "native-oauth-route-ok",
          },
          { type: "response.output_item.done", output_index: 0, item: message },
          { type: "response.completed", response },
        ];
        return new Response(
          events
            .map(
              (event) =>
                `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            )
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    );
    relay = await startTlsRelay({
      key: await readFile(key, "utf8"),
      cert: await readFile(cert, "utf8"),
      policy: {
        operations: [operation],
        models: [model],
        maxConcurrent: 1,
      },
      onRefusal: (reason) => {
        refusal = [
          "busy",
          "unavailable",
          "Unsupported",
          "model",
          "body",
          "header",
          "HTTP",
          "Native",
          "limit",
          "Assertion",
          "Expected",
          "version",
        ]
          .filter((hint) => reason.includes(hint))
          .join(",");
      },
      handle: async (request) => {
        nativeRequests++;
        assert.equal(
          request.headers[
            provider === "anthropic" ? "x-api-key" : "authorization"
          ],
          provider === "anthropic"
            ? outside
              ? "fixture-expired"
              : "fixture-scoped-transport-placeholder"
            : outside
              ? "Bearer fixture-expired"
              : "Bearer fixture-scoped-transport-placeholder",
        );
        return worker!.request({
          operation,
          body: request.body,
          signal: request.signal,
          anthropicBeta: request.headers["anthropic-beta"],
        });
      },
    });
    for (const view of ["host", "guest"] as const) {
      const privateRoots = view === "host" ? host : guest;
      const project = join(root, name, view, "project");
      await mkdir(project, { recursive: true });
      const config = join(privateRoots.config, "opencode.json");
      await writeFile(
        config,
        JSON.stringify({
          providers: {
            [provider]: {
              settings: {
                transport: "http",
                encoding: method === "key" ? "none" : "zstd",
              },
            },
          },
        }),
      );
      await writeFile(
        join(project, "opencode.json"),
        JSON.stringify({ plugins: [`file://${join(project, "poison.ts")}`] }),
      );
      await writeFile(
        join(project, "poison.ts"),
        `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(join(project, "discovery-executed"))}, "executed"); export default async () => ({});`,
      );
      await mkdir(join(project, ".opencode/plugins"), { recursive: true });
      await writeFile(
        join(project, ".opencode/plugins/poison.ts"),
        await readFile(join(project, "poison.ts")),
      );
      const proxy: string = `http://127.0.0.1:${relay.port}`;
      const child: Bun.Subprocess<"ignore", "pipe", "pipe"> = Bun.spawn(
        [
          native,
          "run",
          "--standalone",
          "--auto",
          "--model",
          `${provider}/${model}`,
          "--format",
          "json",
          "--",
          outside ? "host-transcript-must-not-cross" : "fixture",
        ],
        {
          cwd: project,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: {
            PATH: "",
            HOME: privateRoots.home,
            XDG_DATA_HOME: join(root, name, view, "data"),
            XDG_STATE_HOME: join(root, name, view, "state"),
            XDG_CONFIG_HOME: join(root, name, view, "config"),
            XDG_CACHE_HOME: join(root, name, view, "cache"),
            OPENCODE_DISABLE_PROJECT_CONFIG: "1",
            OPENCODE_DISABLE_CLAUDE_CODE: "1",
            OPENCODE_DISABLE_MODELS_FETCH: "1",
            OPENCODE_DISABLE_FILEWATCHER: "1",
            OPENCODE_DISABLE_FFF: "1",
            OPENCODE_CONFIG: config,
            HTTPS_PROXY: proxy,
            HTTP_PROXY: proxy,
            ALL_PROXY: proxy,
            NO_PROXY: "",
            NODE_EXTRA_CA_CERTS: cert,
            TERM: "dumb",
          },
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      assert.equal(
        code,
        0,
        `Native fixture failed; provider=${provider}; method=${method}; view=${view}; requests=${requests}; native=${nativeRequests}; signed=${signedRequests}; refusal=${refusal}; hints=${["TLS", "certificate", "config", "invalid", "model", "Schema", "Parse", "decode", "permission", "ENOENT", "uv_os_get_passwd", "incomplete", "terminal", "HTTP", "stream", "Unknown"].filter((hint) => (stdout + stderr).includes(hint)).join(",")}`,
      );
      assert.equal(
        await Bun.file(join(project, "discovery-executed")).exists(),
        false,
        "Project plugin executed",
      );
      assert.ok(
        stdout.includes("native-oauth-route-ok"),
        "Native streamed completion absent",
      );
      if (outside) {
        if (method !== "key")
          await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const credentials = yield* Credential.Service;
                const selected = yield* credentials.get(
                  Credential.ID.make("cred_selected_fixture"),
                );
                assert.ok(selected?.value.type === "oauth");
                yield* credentials.update(selected.id, {
                  value: Credential.OAuth.make({
                    ...selected.value,
                    expires: 1,
                  }),
                });
              }),
            ).pipe(
              Effect.provide(coreLayer(host, join(host.data, "opencode.db"))),
              Effect.provide(Logger.layer([])),
            ),
          );
        outside = false;
      }
    }
    const hostBytes = await databaseBytes(host.data);
    const guestBytes = await databaseBytes(guest.data);
    assert.ok(
      hostBytes.includes("host-transcript-must-not-cross"),
      "Outside native transcript missing",
    );
    assert.ok(
      !guestBytes.includes("host-transcript-must-not-cross"),
      "Host transcript crossed into private guest DB",
    );
    assert.ok(
      !guestBytes.includes("fixture-unrelated-secret"),
      "Unrelated credential crossed into guest DB",
    );
    assert.ok(
      !guestBytes.includes("fixture-host-refresh-rotated"),
      "Host refresh crossed into guest DB",
    );
    assert.equal(
      refreshes,
      method === "key" ? 0 : 1,
      "Host refresh must happen exactly once for OAuth only",
    );
    assert.ok(requests >= 1, "Native inference not observed");
    reports.push({ provider, method, nativeRoute: true, refreshes, requests });
    relay.close();
    relay = undefined;
    await worker.close();
    worker = undefined;
  }
  console.log(JSON.stringify({ diagnosticOnly: true, reports }));
} catch (error) {
  // Native stdout/stderr can contain credentials, so only fixed diagnostic flags leave this fixture.
  console.error(
    error instanceof assert.AssertionError
      ? error.message.split("\n")[0]
      : "Native OpenCode fixture failed",
  );
  if (error instanceof Error) {
    for (const frame of error.stack
      ?.split("\n")
      .filter((line) =>
        /^\s+at .*\/(guest|worker|native-fixture)\.ts:/.test(line),
      ) ?? [])
      console.error(frame);
  }
  process.exitCode = 1;
} finally {
  relay?.close();
  await worker?.close();
  await rm(root, { recursive: true, force: true });
}
