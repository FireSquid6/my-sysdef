import { expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  chmod,
  link,
  unlink,
  rename,
  symlink,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { zstdDecompressSync } from "node:zlib";
import {
  startBoundedAuthWorker,
  startBoundedFixtureAuthWorker,
  isBoundedAuthWorker,
  type AuthWorkerTools,
} from "../scripts/agent-safe/opencode-auth/controller.ts";
import type { WorkerConfiguration } from "../scripts/agent-safe/opencode-auth/protocol.ts";
import {
  prepareNativeOpenCode,
  validatePreparedNativeOpenCode,
  nativeOpenCodeApprovalPath,
} from "../scripts/agent-safe/opencode-auth/preparation.ts";
import {
  directFetch,
  nativeRefreshFetch,
} from "../scripts/agent-safe/opencode-auth/network.ts";
import {
  validateOperation,
  canonicalOperation,
  limits,
  type AuthRequest,
} from "../scripts/agent-safe/opencode-auth/protocol.ts";

const selection = {
  provider: "openai" as const,
  method: "chatgpt-browser" as const,
  models: ["fixture-model"],
};
const request = (changes: Partial<AuthRequest> = {}): AuthRequest => ({
  operation: "codex.responses",
  body: new TextEncoder().encode('{"model":"fixture-model","input":[]}'),
  signal: new AbortController().signal,
  ...changes,
});

test("native auth operations distinguish legacy Codex from official token-sharing routes", () => {
  expect(validateOperation(request(), selection)).toBe(
    "https://chatgpt.com/backend-api/codex/responses",
  );
  const sharing = { ...selection, method: "chatgpt-token-sharing" as const };
  expect(
    validateOperation(request({ operation: "openai.responses" }), sharing),
  ).toBe("https://api.openai.com/v1/responses");
  expect(() => validateOperation(request(), sharing)).toThrow();
  expect(() =>
    validateOperation(request({ operation: "openai.responses" }), selection),
  ).toThrow();
});

test("stored native keys retain the selected provider API route", () => {
  expect(
    validateOperation(request({ operation: "openai.responses" }), {
      ...selection,
      method: "key",
    }),
  ).toBe("https://api.openai.com/v1/responses");
  expect(
    validateOperation(request({ operation: "anthropic.messages" }), {
      ...selection,
      provider: "anthropic",
      method: "key",
    }),
  ).toBe("https://api.anthropic.com/v1/messages");
  expect(() =>
    validateOperation(request(), { ...selection, provider: "anthropic" }),
  ).toThrow();
});

test("native Anthropic beta query and reviewed feature headers stay explicit", () => {
  const native = {
    ...selection,
    provider: "anthropic" as const,
    method: "key" as const,
  };
  expect(
    validateOperation(
      request({
        operation: "anthropic.betaMessages",
        anthropicBeta: "interleaved-thinking-2025-05-14",
      }),
      native,
    ),
  ).toBe("https://api.anthropic.com/v1/messages?beta=true");
  expect(() =>
    validateOperation(
      request({
        operation: "anthropic.betaMessages",
        anthropicBeta: "unreviewed-feature",
      }),
      native,
    ),
  ).toThrow();
  expect(() =>
    validateOperation(
      request({ anthropicBeta: "interleaved-thinking-2025-05-14" }),
      selection,
    ),
  ).toThrow();
});

test("native auth forwards canonical JSON, never ambiguous duplicate model bytes", () => {
  const normalized = canonicalOperation(
    request({
      body: new TextEncoder().encode(
        '{"model":"blocked","model":"fixture-model","input":[]}',
      ),
    }),
    selection,
  );
  expect(new TextDecoder().decode(normalized.body)).toBe(
    '{"model":"fixture-model","input":[]}',
  );
});

test("no resolve/list/refresh/session/shell/path/environment/header or source API", () => {
  for (const operation of [
    "credential.list",
    "credential.resolve",
    "refresh",
    "session.create",
    "shell",
    "https://evil.invalid",
    "__proto__",
    "toString",
  ]) {
    expect(() =>
      validateOperation(
        request({ operation: operation as AuthRequest["operation"] }),
        selection,
      ),
    ).toThrow();
  }
  for (const key of [
    "path",
    "env",
    "headers",
    "source",
    "plugin",
    "config",
    "command",
    "url",
    "sessionID",
    "credentialID",
  ]) {
    expect(() =>
      validateOperation({ ...request(), [key]: "forbidden" }, selection),
    ).toThrow();
  }
});

test("malformed UTF8/JSON, wrong model, unsupported OAuth method and oversized requests fail closed", () => {
  for (const body of [
    "null",
    "[]",
    "{}",
    '{"model":"unrelated"}',
    '{"model":42}',
    "{",
    '{"model":"fixture-model/../unrelated"}',
  ]) {
    expect(() =>
      validateOperation(
        request({ body: new TextEncoder().encode(body) }),
        selection,
      ),
    ).toThrow();
  }
  expect(() =>
    validateOperation(request({ body: new Uint8Array([0xff]) }), selection),
  ).toThrow();
  expect(() =>
    validateOperation(
      request({ body: new Uint8Array(limits.requestBytes + 1) }),
      selection,
    ),
  ).toThrow();
  expect(() =>
    validateOperation(request(), {
      ...selection,
      method: "command" as typeof selection.method,
    }),
  ).toThrow();
});

test("native refresh and inference direct fetch deny ambient proxies, extra endpoints and oversized refresh output", async () => {
  let calls = 0;
  const underlying = Object.assign(
    async (_url: URL | RequestInfo, init?: RequestInit) => {
      calls++;
      expect((init as RequestInit & { proxy: boolean }).proxy).toBe(false);
      expect(init?.redirect).toBe("error");
      return Response.json({ fixture: true });
    },
    { preconnect: () => {} },
  );
  const direct = directFetch(underlying);
  const refresh = nativeRefreshFetch(direct, "chatgpt-token-sharing");
  const init = {
    method: "POST",
    body: "grant_type=refresh_token&refresh_token=fixture&client_id=fixture",
  };
  await refresh("https://auth.openai.com/api/accounts/oauth/token", init);
  for (const url of [
    "https://auth.openai.com/oauth/token",
    "https://evil.invalid",
    "file:///tmp/forbidden",
  ])
    await expect(refresh(url, init)).rejects.toThrow();
  await expect(
    refresh("https://auth.openai.com/api/accounts/oauth/token", {
      ...init,
      body: "grant_type=authorization_code",
    }),
  ).rejects.toThrow();
  expect(calls).toBe(1);
  const tooLarge = nativeRefreshFetch(
    async () => new Response(new Uint8Array(64 * 1024 + 1)),
    "chatgpt-headless",
  );
  await expect(
    tooLarge("https://auth.openai.com/oauth/token", init),
  ).rejects.toThrow();
});

const nativeFixture = process.env.AGENT_SAFE_TEST_OPENCODE_AUTH_NATIVE_FIXTURE;
test.skipIf(!nativeFixture)(
  "official standalone native OAuth route via scoped placeholder (diagnostic namespace)",
  async () => {
    const child = Bun.spawn([nativeFixture!], {
      cwd: "/",
      env: { PATH: "", HOME: "/nonexistent" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.diagnosticOnly).toBe(true);
    expect(
      report.reports.map(
        ({
          requests,
          ...result
        }: {
          requests: number;
          provider: string;
          method: string;
          nativeRoute: boolean;
          refreshes: number;
        }) => {
          expect(requests).toBeGreaterThanOrEqual(1);
          return result;
        },
      ),
    ).toEqual([
      ...["chatgpt-browser", "chatgpt-headless", "chatgpt-token-sharing"].map(
        (method) => ({
          provider: "openai",
          method,
          nativeRoute: true,
          refreshes: 1,
        }),
      ),
      ...["openai", "anthropic"].map((provider) => ({
        provider,
        method: "key",
        nativeRoute: true,
        refreshes: 0,
      })),
    ]);
  },
);

async function approvalFixture() {
  const accountHome = await mkdtemp(join(tmpdir(), "agent-safe-oc-approval-"));
  const data = join(accountHome, ".local/share/opencode"),
    state = join(accountHome, ".local/state/opencode");
  for (const directory of [data, state, join(accountHome, ".config")])
    await mkdir(directory, { recursive: true, mode: 0o700 });
  const database = join(data, "opencode.db");
  await writeFile(database, "OPAQUE_NOT_SQLITE_FAKE_CREDENTIAL_SENTINEL", {
    mode: 0o600,
  });
  const context = { accountHome, env: { HOME: accountHome } };
  const confirmation = {
    ...context,
    allOutsideClientsStopped: true as const,
    confirmedVersion: "2.2.5" as const,
    confirmedDefaultLocations: true as const,
  };
  return {
    context,
    confirmation,
    data,
    state,
    database,
    marker: nativeOpenCodeApprovalPath(context),
    cleanup: () => rm(accountHome, { recursive: true, force: true }),
  };
}

test("explicit native approval is metadata-only, exclusive, private and bound to default identities", async () => {
  const fixture = await approvalFixture();
  try {
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow("not approved");
    const before = await readFile(fixture.database);
    await expect(
      prepareNativeOpenCode({
        ...fixture.confirmation,
        allOutsideClientsStopped: false as true,
      }),
    ).rejects.toThrow();
    await expect(
      prepareNativeOpenCode({
        ...fixture.confirmation,
        confirmedVersion: "other" as "2.2.5",
      }),
    ).rejects.toThrow();
    const identity = await prepareNativeOpenCode(fixture.confirmation);
    expect(identity).toEqual({
      version: "2.2.5",
      database: fixture.database,
      data: fixture.data,
      state: fixture.state,
    });
    expect(await readFile(fixture.database)).toEqual(before);
    expect((await stat(fixture.marker)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(fixture.marker))).mode & 0o777).toBe(0o700);
    expect(await readFile(fixture.marker, "utf8")).not.toContain(
      "FAKE_CREDENTIAL_SENTINEL",
    );
    await expect(prepareNativeOpenCode(fixture.confirmation)).rejects.toThrow();
    expect(await validatePreparedNativeOpenCode(fixture.context)).toEqual(
      identity,
    );
    await writeFile(
      fixture.database,
      "IN_PLACE_NATIVE_REFRESH_CONTENT_CHANGES_ARE_NOT_FROZEN",
    );
    expect(await validatePreparedNativeOpenCode(fixture.context)).toEqual(
      identity,
    );
    await rename(fixture.database, fixture.database + ".original");
    await writeFile(fixture.database, before, { mode: 0o600 });
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow("not approved");
  } finally {
    await fixture.cleanup();
  }
});

test("approval refuses competing environments, symlinks, hardlinks, permissions and tampered markers", async () => {
  const fixture = await approvalFixture();
  try {
    await prepareNativeOpenCode(fixture.confirmation);
    for (const key of [
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "OPENCODE_DB",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_TEST_HOME",
      "OPENCODE_CHANNEL",
      "OPENCODE_DISABLE_CHANNEL_DB",
      "HOME",
    ]) {
      await expect(
        validatePreparedNativeOpenCode({
          ...fixture.context,
          env: { ...fixture.context.env, [key]: "/competing" },
        }),
      ).rejects.toThrow("not approved");
    }
    await link(fixture.marker, fixture.marker + ".alias");
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await unlink(fixture.marker + ".alias");
    await chmod(fixture.marker, 0o644);
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await chmod(fixture.marker, 0o600);
    await link(fixture.database, fixture.database + ".alias");
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await unlink(fixture.database + ".alias");
    await rename(fixture.state, fixture.state + ".original");
    await symlink(fixture.state + ".original", fixture.state);
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await unlink(fixture.state);
    await rename(fixture.state + ".original", fixture.state);
    await rename(fixture.marker, fixture.marker + ".original");
    await symlink(fixture.marker + ".original", fixture.marker);
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await unlink(fixture.marker);
    await rename(fixture.marker + ".original", fixture.marker);
    await chmod(dirname(fixture.marker), 0o755);
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await chmod(dirname(fixture.marker), 0o700);
    await chmod(fixture.database, 0o644);
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await chmod(fixture.database, 0o600);
    const marker = await readFile(fixture.marker, "utf8");
    await writeFile(
      fixture.marker,
      marker.replace('"version":"2.2.5"', '"version":"other"'),
    );
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
    await writeFile(fixture.marker, " ".repeat(16_385));
    await expect(
      validatePreparedNativeOpenCode(fixture.context),
    ).rejects.toThrow();
  } finally {
    await fixture.cleanup();
  }
});

const boundedRoot = process.env.AGENT_SAFE_TEST_OPENCODE_AUTH_FIXTURE_ROOT;
const hostToolsFile = process.env.AGENT_SAFE_TEST_OPENCODE_AUTH_HOST_TOOLS;
const canBound =
  !!boundedRoot &&
  !!hostToolsFile &&
  !!process.env.AGENT_SAFE_TEST_OPENCODE_AUTH_FIXTURE;

async function boundedFixture(provider: "openai" | "anthropic" = "openai") {
  const host = JSON.parse(await readFile(hostToolsFile!, "utf8"));
  const runtime = JSON.parse(
    await readFile(
      join(boundedRoot!, "share/agent-safe-opencode-auth/runtime.json"),
      "utf8",
    ),
  );
  const tools: AuthWorkerTools = {
    python: host.python,
    systemdRun: host.systemdRun,
    systemctl: host.systemctl,
    bun: runtime.bun,
    bunfig: runtime.bunfig,
    workerBinary: runtime.workerBinary,
  };
  const root = await mkdtemp(join(tmpdir(), "agent-safe-oc-bounded-"));
  const roots = Object.fromEntries(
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
    ].map((name) => [name, join(root, name)]),
  ) as WorkerConfiguration["roots"];
  await Promise.all(
    Object.values(roots).map((directory) => mkdir(directory, { mode: 0o700 })),
  );
  const seed = Bun.spawn(
    [
      process.env.AGENT_SAFE_TEST_OPENCODE_AUTH_FIXTURE!,
      "--child",
      provider === "anthropic" ? "init-anthropic-key" : "init",
      root,
      provider === "anthropic" ? "key" : "chatgpt-headless",
    ],
    {
      cwd: "/",
      env: { PATH: "", HOME: roots.home },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [seedCode, seedError] = await Promise.all([
    seed.exited,
    new Response(seed.stderr).text(),
    new Response(seed.stdout).text(),
  ]);
  expect(seedCode).toBe(0);
  expect(seedError).toBe("");
  const key = join(root, "ca.key"),
    certificate = join(root, "ca.crt");
  const openssl = Bun.spawn(
    [
      host.openssl,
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
      certificate,
      "-subj",
      "/CN=agent-safe-fixture",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    {
      env: { PATH: "", OPENSSL_CONF: "/dev/null" },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  expect(await openssl.exited).toBe(0);
  let refreshes = 0;
  let held: ReadableStreamDefaultController<Uint8Array> | undefined;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: await readFile(key), cert: await readFile(certificate) },
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/oauth/token") {
        const body = new URLSearchParams(await request.text());
        expect(body.get("refresh_token")).toBe("fixture-one-use-refresh");
        expect(++refreshes).toBe(1);
        return Response.json({
          access_token: "fixture-bounded-access",
          refresh_token: "fixture-bounded-rotated",
          expires_in: 1_000_000_000_000,
          id_token: "e30.e30.fixture",
        });
      }
      expect(url.pathname).toBe(
        provider === "anthropic"
          ? "/v1/messages"
          : "/backend-api/codex/responses",
      );
      if (provider === "anthropic") {
        expect(url.search).toBe("?beta=true");
        expect(request.headers.get("x-api-key")).toBe(
          "fixture-native-anthropic-key",
        );
      } else
        expect(request.headers.get("authorization")).toBe(
          "Bearer fixture-bounded-access",
        );
      expect(request.headers.get("content-type")).toBe("application/json");
      const payload = new Uint8Array(await request.arrayBuffer());
      expect(
        JSON.parse(
          request.headers.get("content-encoding") === "zstd"
            ? zstdDecompressSync(payload).toString()
            : new TextDecoder().decode(payload),
        ).model,
      ).toBe("fixture-model");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(output) {
            held = output;
            output.enqueue(
              new TextEncoder().encode("data: bounded-stream\n\n"),
            );
          },
          cancel() {
            held = undefined;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  await writeFile(
    join(root, "fixture-network.json"),
    JSON.stringify({
      marker: "agent-safe-opencode-auth-fixture-v1",
      port: upstream.port,
    }),
    { mode: 0o600 },
  );
  const state = join(root, "controller");
  await mkdir(state, { mode: 0o700 });
  const config: WorkerConfiguration = {
    roots,
    database: join(roots.data, "opencode.db"),
    provider,
    models: ["fixture-model"],
    sessionID: "fixture-bounded-session",
    scopeToken: "fixture-bounded-opaque-transport",
    preparedNativeIdentity: true,
    expectedCredentialID: null,
    expectedMethod: null,
    guestDirectory: join(state, "data"),
  };
  return {
    root,
    state,
    config,
    tools,
    refreshes: () => refreshes,
    release() {
      held?.close();
      held = undefined;
    },
    async cleanup() {
      await upstream.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}
async function firstStream(response: Response) {
  const reader = response.body!.getReader();
  let value = "";
  while (!value.includes("\n\n")) {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    value += new TextDecoder().decode(chunk.value);
  }
  expect(value).toBe("data: bounded-stream\n\n");
  return reader;
}
async function emptyGroup(directory: string) {
  try {
    expect(await readFile(join(directory, "cgroup.events"), "utf8")).toContain(
      "populated 0",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

test.skipIf(!canBound)(
  "R1 actual bounded SDK unit: kernel gate, local TLS refresh/stream, new private DB, cancel/whole-unit stop",
  async () => {
    const fixture = await boundedFixture();
    let worker:
      | Awaited<ReturnType<typeof startBoundedFixtureAuthWorker>>
      | undefined;
    try {
      await expect(
        startBoundedAuthWorker(
          { state: fixture.state, config: fixture.config },
          fixture.tools,
        ),
      ).rejects.toThrow("provenance");
      worker = await startBoundedFixtureAuthWorker(
        { state: fixture.state, config: fixture.config },
        fixture.tools,
      );
      expect(isBoundedAuthWorker(worker)).toBe(true);
      expect(isBoundedAuthWorker({ ...worker })).toBe(false);
      expect(worker.ready.guestPrepared).toBe(true);
      expect(worker.ready.guestDirectory).toBe(fixture.config.guestDirectory);
      expect(worker.ready.protectedPaths).toEqual([
        fixture.config.database,
        dirname(fixture.config.database),
        fixture.config.roots.config,
        fixture.config.roots.state,
      ]);
      const group = worker.ready.effective.path;
      expect(await readFile(join(group, "cpu.max"), "utf8")).toBe(
        "100000 100000\n",
      );
      expect(await readFile(join(group, "memory.max"), "utf8")).toBe(
        "1073741824\n",
      );
      expect(await readFile(join(group, "memory.swap.max"), "utf8")).toBe(
        "0\n",
      );
      expect(await readFile(join(group, "pids.max"), "utf8")).toBe("64\n");
      expect(
        await readFile(`/proc/${worker.ready.pid}/cgroup`, "utf8"),
      ).toContain(worker.unit);
      await expect(
        worker.request(
          request({ operation: "credential.list" as AuthRequest["operation"] }),
        ),
      ).rejects.toThrow();
      await expect(
        worker.forward({
          ...request(),
          headers: { authorization: "Bearer wrong" },
        }),
      ).rejects.toThrow("scoped");
      expect(fixture.refreshes()).toBe(0);
      const response = await worker.forward({
        ...request(),
        headers: { authorization: `Bearer ${fixture.config.scopeToken}` },
      });
      const reader = await firstStream(response);
      fixture.release();
      expect((await reader.read()).done).toBe(true);
      expect(fixture.refreshes()).toBe(1);
      const frozen = {
        ...fixture.config,
        guestDirectory: null,
        expectedCredentialID: worker.ready.credentialID,
        expectedMethod: worker.ready.method,
      };
      await worker.close();
      expect(isBoundedAuthWorker(worker)).toBe(false);
      await emptyGroup(group);
      worker = await startBoundedFixtureAuthWorker(
        { state: fixture.state, config: frozen },
        fixture.tools,
      );
      const abort = new AbortController();
      await firstStream(
        await worker.request(request({ signal: abort.signal })),
      );
      const canceledGroup = worker.ready.effective.path;
      abort.abort();
      await worker.close();
      await emptyGroup(canceledGroup);
      expect(fixture.refreshes()).toBe(1);
    } finally {
      await worker?.close();
      await fixture.cleanup();
    }
  },
);

test.skipIf(!canBound)(
  "R1 bounded Anthropic native key uses exact beta route and no OAuth refresh",
  async () => {
    const fixture = await boundedFixture("anthropic");
    let worker:
      | Awaited<ReturnType<typeof startBoundedFixtureAuthWorker>>
      | undefined;
    try {
      worker = await startBoundedFixtureAuthWorker(
        { state: fixture.state, config: fixture.config },
        fixture.tools,
      );
      expect(worker.ready.method).toBe("key");
      expect(worker.ready.operation).toBe("anthropic.betaMessages");
      const reader = await firstStream(
        await worker.forward({
          ...request({ operation: "anthropic.betaMessages" }),
          headers: { "x-api-key": fixture.config.scopeToken },
        }),
      );
      fixture.release();
      expect((await reader.read()).done).toBe(true);
      expect(fixture.refreshes()).toBe(0);
      const group = worker.ready.effective.path;
      await worker.close();
      await emptyGroup(group);
    } finally {
      await worker?.close();
      await fixture.cleanup();
    }
  },
);

for (const fault of ["controller-death", "model-channel-death"] as const) {
  test.skipIf(!canBound)(
    `R1 ${fault} revokes the whole actual auth unit through owned supervision`,
    async () => {
      const fixture = await boundedFixture();
      let client: Bun.Subprocess | undefined;
      let watch: Bun.Subprocess | undefined;
      try {
        const state = join(fixture.root, "lease-controller");
        await mkdir(state, { mode: 0o700 });
        const root = dirname(dirname(fixture.tools.workerBinary));
        client = Bun.spawn(
          [
            fixture.tools.bun,
            "--no-env-file",
            `--config=${fixture.tools.bunfig}`,
            join(root, "lib/opencode-auth/controller-fixture-parent.ts"),
          ],
          {
            cwd: "/",
            env: { HOME: "/nonexistent", PATH: "" },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        (client.stdin as import("bun").FileSink).write(
          JSON.stringify({
            options: {
              state,
              config: { ...fixture.config, guestDirectory: null },
            },
            tools: fixture.tools,
          }) + "\n",
        );
        const lines = createInterface({
          input: Readable.from(client.stdout as AsyncIterable<Uint8Array>),
        });
        const ready = await lines[Symbol.asyncIterator]().next();
        expect(ready.done).toBe(false);
        const metadata = JSON.parse(ready.value!);
        watch = Bun.spawn(
          [
            fixture.tools.python,
            "-I",
            join(root, "lib/opencode-auth/wait-cgroup.py"),
          ],
          {
            env: { PATH: "", PYTHONNOUSERSITE: "1" },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        (watch.stdin as import("bun").FileSink).write(
          JSON.stringify({ path: metadata.path }) + "\n",
        );
        (watch.stdin as import("bun").FileSink).end();
        const watching = createInterface({
          input: Readable.from(watch.stdout as AsyncIterable<Uint8Array>),
        });
        const events = watching[Symbol.asyncIterator]();
        expect((await events.next()).value).toBe("watching");
        if (fault === "controller-death") client.kill("SIGKILL");
        else (client.stdin as import("bun").FileSink).write("break-channel\n");
        await client.exited;
        expect((await events.next()).value).toBe("empty");
        expect(await watch.exited).toBe(0);
        await emptyGroup(metadata.path);
        lines.close();
        watching.close();
      } finally {
        client?.kill();
        watch?.kill();
        if (client) await client.exited;
        if (watch) await watch.exited;
        await fixture.cleanup();
      }
    },
  );
}

const fixture = process.env.AGENT_SAFE_TEST_OPENCODE_AUTH_FIXTURE;
test.skipIf(!fixture)(
  "pinned official core: worker/outside lock contention, one-use refresh, selected-only persistence and no discovery",
  async () => {
    const child = Bun.spawn([fixture!], {
      cwd: "/",
      env: { PATH: "", HOME: "/nonexistent" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const report = JSON.parse(stdout);
    expect(report.fixtureOnly).toBe(true);
    expect(report.storedKeys).toEqual(["openai", "anthropic"]);
    expect(report.cancelledRefreshes).toEqual([
      "chatgpt-browser",
      "chatgpt-headless",
      "chatgpt-token-sharing",
    ]);
    expect(report.results).toEqual(
      ["chatgpt-browser", "chatgpt-headless", "chatgpt-token-sharing"].map(
        (method) => ({
          method,
          processes: 4,
          refreshes: 1,
          persisted: true,
          crossprocessContention: true,
        }),
      ),
    );
    for (const forbidden of [
      "fixture-new-access",
      "fixture-rotated-refresh",
      "fixture-unrelated-secret",
      "fixture-expired-access",
    ]) {
      expect(stdout + stderr).not.toContain(forbidden);
    }
  },
);
