import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isAuthfsHandle, startAuthfs } from "../scripts/agent-safe/authfs/index.ts";

const scripts = resolve(import.meta.dir, "../scripts/agent-safe");
const python = process.env.AGENT_SAFE_TEST_PYTHON ?? "python3";
const binary = process.env.AGENT_SAFE_TEST_AUTHFS;
const pi = process.env.AGENT_SAFE_TEST_PI;
const claude = process.env.AGENT_SAFE_TEST_CLAUDE;
const outsidePi = process.env.AGENT_SAFE_TEST_OUTSIDE_PI;
const systemdRun = process.env.AGENT_SAFE_TEST_SYSTEMD_RUN;
const systemctl = process.env.AGENT_SAFE_TEST_SYSTEMCTL;
const legacyBinary = process.env.AGENT_SAFE_TEST_LEGACY_AUTHFS;

async function pythonCheck(file: string, args: string[] = []): Promise<void> {
  const child = Bun.spawn([python, join(scripts, "authfs", file), ...args], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(status, stdout + stderr).toBe(0);
}

test("Native refresh policies preserve metadata and reject unsafe fields/source races", async () => {
  await pythonCheck("store_test.py");
  expect(isAuthfsHandle({ source: "/tmp/fake", destination: "/tmp/fake", mode: "rw" })).toBe(false);
});

test.skipIf(!binary)("actual FUSE staging/flush/lock policy and cleanup", async () => {
  await pythonCheck("mount_test.py", [binary!]);
});

test.skipIf(!binary)("actual Claude temp/ftruncate/close/rename FUSE ABI", async () => {
  await pythonCheck("claude_mount_test.py", [binary!]);
});

for (const provider of ["anthropic", "openai-codex"]) {
  test.skipIf(!binary || !pi)(`official Pi ${provider} OAuth refresh once across host/namespace views`, async () => {
    await pythonCheck("native_test.py", [binary!, process.execPath, pi!, scripts, provider]);
  });
}

test.skipIf(!binary || !pi)("stored literal API key stays native/read-only without env copy or OAuth fallback", async () => {
  await pythonCheck("native_test.py", [binary!, process.execPath, pi!, scripts, "anthropic", "pi", outsidePi ?? pi!, "api_key"]);
});

test.skipIf(!binary || !claude)("official Claude atomic refresh shares both native host/namespace locks", async () => {
  await pythonCheck("native_test.py", [binary!, process.execPath, claude!, scripts, "anthropic", "claude"]);
});

for (const variant of ["create", "retain"]) {
  test.skipIf(!binary || !claude)(`official Claude receipt-bound optional refresh expiry ${variant}`, async () => {
    await pythonCheck("native_test.py", [binary!, process.execPath, claude!, scripts, "anthropic", "claude", claude!, "oauth", variant]);
  });
}

for (const provider of ["anthropic", "openai-codex"]) {
  test.skipIf(!binary || !pi || !outsidePi)(`Pi 1.10 ${provider} refresh reused by outside Pi 1.5.2`, async () => {
    await pythonCheck("native_test.py", [binary!, process.execPath, pi!, scripts, provider, "pi", outsidePi!]);
  });
}

test.skipIf(!binary || !systemdRun || !systemctl).each(["pi", "claude"] as const)(
  "%s production starter enforces independent cgroup, rejection event and teardown", async client => {
  const root = await mkdtemp(join(tmpdir(), "authfs-service-"));
  const authBase = join(root, "auth-only");
  await mkdir(authBase, { mode: 0o700 });
  if (client === "claude") await mkdir(join(authBase, "credentials"), { mode: 0o700 });
  const relativeFile = client === "claude" ? "credentials/.credentials.json" : "auth.json";
  const source = join(authBase, relativeFile);
  const staging = join(root, "staging");
  await mkdir(staging, { mode: 0o700 });
  const value = client === "pi"
    ? { anthropic: { type: "oauth", access: "sk-ant-oat01-fixture-access", refresh: "fixture-refresh", expires: 0 } }
    : { claudeAiOauth: { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: 0, scopes: ["user:inference"] } };
  await writeFile(source, JSON.stringify(value), { mode: 0o600 });
  let handle: Awaited<ReturnType<typeof startAuthfs>> | undefined;
  try {
    handle = await startAuthfs({ client, binary: binary!, sourceAuthPath: source, provider: "anthropic", stagingParent: staging,
      tools: { systemdRun: systemdRun!, systemctl: systemctl! } });
    expect(isAuthfsHandle(handle)).toBe(true);
    expect(handle.destination).toBe(authBase);
    expect(handle.client).toBe(client);
    expect(handle.provider).toBe("anthropic");
    expect(handle.schema).toBe(2);
    expect(handle.receiptBound).toBe(true);
    expect(handle.inferenceBound).toBe(true);
    expect(handle.authType).toBe("oauth");
    expect(await handle.getInferenceBinding()).toEqual({
      headers: { authorization: `Bearer ${client === "pi" ? value.anthropic!.access : value.claudeAiOauth!.accessToken}` },
      ...(client === "claude" ? { scopes: ["user:inference"] } : {}),
    });
    expect(handle.identity.filesystemType).toBe(0x65735546);
    expect(handle.identity.inode).toBe(1);
    expect(handle.identity.device).toBeGreaterThan(0);
    expect(JSON.parse(await readFile(join(handle.source, relativeFile), "utf8"))).toEqual(value);
    const locks = client === "pi" ? ["auth.json.lock"]
      : ["credentials/.oauth_refresh.lock", "credentials.lock", "credentials/.storage-write.lock"];
    for (const lock of locks) await mkdir(join(handle.source, lock));
    const nonce = await handle.beginRefresh(createHash("sha256").update("fixture-refresh").digest("hex"),
      client === "claude" ? "user:inference" : undefined);
    const access = client === "pi" ? "sk-ant-oat01-fixture-new" : "fixture-new";
    const earlyExpiryMs = client === "pi" ? 300000 : 0;
    await handle.commitReceipt(nonce, { access, refresh: "fixture-new-refresh", expiresInMs: 3600000, earlyExpiryMs });
    const updated = client === "pi"
      ? { anthropic: { ...value.anthropic!, access, refresh: "fixture-new-refresh", expires: Date.now() + 3600000 - earlyExpiryMs } }
      : { claudeAiOauth: { ...value.claudeAiOauth!, accessToken: access, refreshToken: "fixture-new-refresh", expiresAt: Date.now() + 3600000 } };
    if (client === "claude") {
      const temporary = join(handle.source, `${relativeFile}.tmp.1234abcd`);
      await writeFile(temporary, JSON.stringify(updated), { flag: "wx", mode: 0o600 });
      await rename(temporary, join(handle.source, relativeFile));
    } else await writeFile(join(handle.source, relativeFile), JSON.stringify(updated));
    expect(JSON.parse(await readFile(source, "utf8"))).toEqual(updated);
    expect((await handle.getInferenceBinding()).headers).toEqual({ authorization: `Bearer ${access}` });
    await handle.cancelReceipt(nonce);
    try { await writeFile(join(handle.source, relativeFile), '{"apiKeyHelper":"!fixture"}'); }
    catch (error) { expect((error as NodeJS.ErrnoException).code).toBe("EACCES"); }
    await handle.violation;
    expect(JSON.parse(await readFile(source, "utf8"))).toEqual(updated);
    for (const lock of locks.reverse()) await rmdir(join(handle.source, lock));
    await handle.close();
    expect(isAuthfsHandle(handle)).toBe(false);
    expect(await Bun.file(join(handle.source, relativeFile)).exists()).toBe(false);
    await handle.close();
    const rejected = JSON.stringify({ anthropic: { type: "api_key", key: "!fixture-never-execute" } });
    await writeFile(source, rejected);
    await expect(startAuthfs({ client, binary: binary!, sourceAuthPath: source, provider: "anthropic", stagingParent: staging,
      tools: { systemdRun: systemdRun!, systemctl: systemctl! } })).rejects.toThrow();
    expect(await readdir(staging)).toEqual([]);
    expect(await readFile(source, "utf8")).toBe(rejected);
  } finally {
    await handle?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!binary || !systemdRun || !systemctl)("producer binds actual auth type and rejects live type drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "authfs-types-"));
  const auth = join(root, "auth");
  const staging = join(root, "staging");
  await mkdir(auth, { mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  const source = join(auth, "auth.json");
  const input = { binary: binary!, sourceAuthPath: source, provider: "anthropic" as const, stagingParent: staging,
    tools: { systemdRun: systemdRun!, systemctl: systemctl! } };
  const oauth = { anthropic: { type: "oauth", access: "sk-ant-oat01-fixture", refresh: "fixture-refresh", expires: 0 } };
  let handle: Awaited<ReturnType<typeof startAuthfs>> | undefined;
  try {
    await writeFile(source, JSON.stringify(oauth), { mode: 0o600 });
    await expect(startAuthfs({ ...input, authType: "api_key" })).rejects.toThrow();
    const literal = { anthropic: { type: "api_key", key: "sk-ant-api03-fixture" } };
    await writeFile(source, JSON.stringify(literal));
    await expect(startAuthfs(input)).rejects.toThrow();
    handle = await startAuthfs({ ...input, authType: "api_key" });
    expect(handle.authType).toBe("api_key");
    expect(await handle.getInferenceBinding()).toEqual({ headers: { "x-api-key": literal.anthropic.key } });
    await expect(handle.beginRefresh("0".repeat(64))).rejects.toThrow();
    expect(JSON.parse(await readFile(source, "utf8"))).toEqual(literal);
    await writeFile(source, JSON.stringify(oauth));
    await expect(handle.getInferenceBinding()).rejects.toThrow();
    await handle.violation;
    expect(JSON.parse(await readFile(source, "utf8"))).toEqual(oauth);
  } finally {
    await handle?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!legacyBinary || !systemdRun || !systemctl)("new producer refuses legacy field-only readiness before branding", async () => {
  const root = await mkdtemp(join(tmpdir(), "authfs-legacy-"));
  const auth = join(root, "auth");
  const staging = join(root, "staging");
  await mkdir(auth, { mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  const source = join(auth, "auth.json");
  const original = JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat01-fixture", refresh: "fixture-refresh", expires: 0 } });
  await writeFile(source, original, { mode: 0o600 });
  try {
    await expect(startAuthfs({ binary: legacyBinary!, sourceAuthPath: source, provider: "anthropic", stagingParent: staging,
      tools: { systemdRun: systemdRun!, systemctl: systemctl! } })).rejects.toThrow();
    expect(await readdir(staging)).toEqual([]);
    expect(await readFile(source, "utf8")).toBe(original);
    expect(await readdir(auth)).toEqual(["auth.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
