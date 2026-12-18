import { lstat, mkdir, realpath, readdir, rename, symlink, link, unlink, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

async function absent(path: string): Promise<boolean> {
  try { await lstat(path); return false; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

async function privateDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o022) !== 0
    || await realpath(path) !== path) throw new Error("Expected canonical user-owned non-shared directory");
}

/** Offline, host-only setup. Never reads credentials; never run automatically at sandbox launch. */
async function prepareFileStore(options: {
  source: string; directory: string; allPiStopped: boolean; filename: "auth.json" | ".credentials.json";
}): Promise<void> {
  const { source, directory, filename } = options;
  if (!options.allPiStopped || !isAbsolute(source) || !isAbsolute(directory)
    || source === join(directory, filename)) throw new Error("Explicit offline preparation required");
  await privateDirectory(dirname(source));
  await privateDirectory(dirname(directory));
  if (!(await absent(`${source}.lock`))) throw new Error("Existing Pi lock; do not migrate a live auth store");
  const target = join(directory, filename);
  const sourceInfo = await lstat(source);
  if (sourceInfo.isSymbolicLink()) {
    await privateDirectory(directory);
    const targetInfo = await lstat(target);
    if (await realpath(source) === target && targetInfo.isFile()
      && targetInfo.uid === process.getuid!() && targetInfo.nlink === 1
      && (targetInfo.mode & 0o077) === 0 && (targetInfo.mode & 0o200) !== 0
      && (await readdir(directory)).every(name => name === filename)) return;
    throw new Error("Existing auth alias requires operator review");
  }
  if (!sourceInfo.isFile() || sourceInfo.uid !== process.getuid!() || sourceInfo.nlink !== 1
    || (sourceInfo.mode & 0o077) !== 0 || (sourceInfo.mode & 0o200) === 0) {
    throw new Error("Expected private writable user-owned regular auth file with one link");
  }
  if (!(await absent(directory))) throw new Error("Auth-only destination must not already exist");
  await mkdir(directory, { mode: 0o700 });
  if ((await lstat(directory)).dev !== sourceInfo.dev) {
    await rmdir(directory);
    throw new Error("Auth-only directory must be on the same filesystem for atomic rename");
  }
  try {
    await rename(source, target);
  } catch (error) {
    await rmdir(directory);
    throw error;
  }
  try {
    await symlink(target, source);
  } catch {
    // Exclusive hard-link rollback cannot overwrite a file created by a concurrent host process.
    try {
      await link(target, source);
      await unlink(target);
      await rmdir(directory);
    } catch {
      throw new Error("Preparation interrupted; auth retained in destination; stop clients and repair aliases manually");
    }
    throw new Error("Preparation failed; original auth restored");
  }
}

export async function preparePiAuthStore(options: {
  source: string; directory: string; allPiStopped: boolean;
}): Promise<void> {
  await prepareFileStore({ ...options, filename: "auth.json" });
}

export async function prepareClaudeAuthStore(options: {
  source: string; base: string; allClaudeStopped: boolean;
}): Promise<{ CLAUDE_SECURESTORAGE_CONFIG_DIR: string }> {
  if (!options.allClaudeStopped || !isAbsolute(options.source) || !isAbsolute(options.base)) {
    throw new Error("Explicit offline Claude preparation required");
  }
  const oldRoot = dirname(options.source);
  await privateDirectory(oldRoot);
  await privateDirectory(dirname(options.base));
  for (const lock of [join(oldRoot, ".oauth_refresh.lock"), join(oldRoot, ".storage-write.lock"), `${oldRoot}.lock`,
    join(options.base, "credentials.lock"), join(options.base, "credentials", ".oauth_refresh.lock"),
    join(options.base, "credentials", ".storage-write.lock")]) {
    if (!(await absent(lock))) throw new Error("Existing Claude lock; stop all clients before preparation");
  }
  const created = await absent(options.base);
  if (created) await mkdir(options.base, { mode: 0o700 });
  await privateDirectory(options.base);
  if ((await lstat(options.base)).mode & 0o077
    || !(await readdir(options.base)).every(name => name === "credentials")) {
    throw new Error("Expected private dedicated Claude auth-only parent");
  }
  const directory = join(options.base, "credentials");
  try {
    await prepareFileStore({ source: options.source, directory, allPiStopped: true, filename: ".credentials.json" });
  } catch (error) {
    if (created && (await readdir(options.base)).length === 0) await rmdir(options.base);
    throw error;
  }
  return { CLAUDE_SECURESTORAGE_CONFIG_DIR: directory };
}

if (import.meta.main) {
  const [flag, confirmation, source, directory, extra] = process.argv.slice(2);
  if (flag !== "--prepare" || confirmation !== "--all-pi-stopped" || !source || !directory || extra) {
    throw new Error("Usage: bun prepare-pi-store.ts --prepare --all-pi-stopped ABSOLUTE_AUTH_JSON NEW_PRIVATE_DIRECTORY");
  }
  await preparePiAuthStore({ source, directory, allPiStopped: true });
  console.log("Prepared shared Pi auth-only store; existing host auth path retained as symlink");
}
