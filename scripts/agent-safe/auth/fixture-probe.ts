import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Transaction = (current: string | undefined) => Promise<{ result: string; next?: string }>;
interface NativeBackend {
  withLockAsync(transaction: Transaction, options?: { signal?: AbortSignal }): Promise<string>;
}
export type BackendConstructor = new (path: string) => NativeBackend;

// Only generated fixture state is read/written; the module argument is code, never an auth store.
export async function probeAuthDirectory(Backend: BackendConstructor): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "agent-safe-auth-"));
  try {
    const canonicalDir = join(root, "auth-only");
    const hostDir = join(root, "host-agent");
    const sandboxDir = join(root, "private-agent");
    await Promise.all([canonicalDir, hostDir, sandboxDir].map(path => mkdir(path, { mode: 0o700 })));
    const canonicalAuth = join(canonicalDir, "auth.json");
    const hostAuth = join(hostDir, "auth.json");
    const sandboxAuth = join(sandboxDir, "auth.json");
    await writeFile(canonicalAuth, JSON.stringify({ generation: 0 }), { mode: 0o600 });
    await Promise.all([hostAuth, sandboxAuth].map(path => symlink(canonicalAuth, path)));
    assert.equal(await realpath(hostAuth), await realpath(sandboxAuth));

    let releaseRefresh!: () => void;
    let enteredRefresh!: () => void;
    const entered = new Promise<void>(resolve => { enteredRefresh = resolve; });
    const release = new Promise<void>(resolve => { releaseRefresh = resolve; });
    const host = new Backend(hostAuth);
    const sandbox = new Backend(sandboxAuth);
    const refresh = host.withLockAsync(async current => {
      assert.equal(JSON.parse(current!).generation, 0);
      enteredRefresh();
      await release;
      return { result: "refreshed", next: JSON.stringify({ generation: 1 }) };
    });
    await entered;
    try {
      // Already-aborted acquisition proves cancellation without waiting on real retry clocks.
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(sandbox.withLockAsync(async () => {
        assert.fail("Aborted transaction executed");
      }, { signal: controller.signal }));
      const realNow = Date.now;
      let clockReads = 0;
      Date.now = () => clockReads++ === 0 ? 0 : 60_000;
      try {
        await assert.rejects(sandbox.withLockAsync(async () => {
          assert.fail("Contended transaction executed");
        }), { code: "ELOCKED" });
      } finally {
        Date.now = realNow;
      }
      assert.equal(await realpath(join(canonicalDir, "auth.json.lock")), join(canonicalDir, "auth.json.lock"));
      assert.equal(JSON.parse(await readFile(sandboxAuth, "utf8")).generation, 0);
    } finally {
      releaseRefresh();
    }
    assert.equal(await refresh, "refreshed");
    let refreshes = 1;
    await sandbox.withLockAsync(async current => {
      if (JSON.parse(current!).generation === 0) refreshes++;
      assert.equal(JSON.parse(current!).generation, 1);
      return { result: "reused" };
    });
    assert.equal(refreshes, 1);
    await assert.rejects(sandbox.withLockAsync(async () => {
      throw new Error("Fixture refresh failure");
    }));
    assert.equal(JSON.parse(await readFile(hostAuth, "utf8")).generation, 1);
    await host.withLockAsync(async () => ({ result: "lock released after failure" }));
    await assert.rejects(realpath(join(canonicalDir, "auth.json.lock")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const modulePath = process.argv[2];
  if (!modulePath) throw new Error("Usage: bun fixture-probe.ts ABSOLUTE_AUTH_STORAGE_MODULE");
  const { FileAuthStorageBackend } = await import(pathToFileURL(resolve(modulePath)).href);
  await probeAuthDirectory(FileAuthStorageBackend);
  console.log("PASS: fixture symlink writes, canonical lock, persistence, cancellation and failure cleanup");
}
