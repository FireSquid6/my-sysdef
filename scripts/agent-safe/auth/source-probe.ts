import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { probeAuthDirectory } from "./fixture-probe.ts";

// Runs the unmodified upstream storage class, not the official packaged client.
const [sourcePath, installedModule] = process.argv.slice(2).map(path => resolve(path));
if (!sourcePath || !installedModule) {
  throw new Error("Usage: bun source-probe.ts PINNED_AUTH_STORAGE_TS INSTALLED_AUTH_STORAGE_JS");
}
const source = await readFile(sourcePath, "utf8");
const begin = source.indexOf("const MAX_EPERM_RETRIES =");
const end = source.indexOf("export class ReadOnlyAuthStorage");
if (begin < 0 || end <= begin) throw new Error("Unsupported upstream storage source layout");
const require = createRequire(installedModule);
const lockfilePath = require.resolve("proper-lockfile");
const lockfilePackage = JSON.parse(await readFile(join(dirname(lockfilePath), "package.json"), "utf8"));
if (lockfilePackage.version !== "4.1.2") throw new Error("Expected proper-lockfile 4.1.2");
const installedCore = dirname(installedModule);
const imports = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import lockfile from ${JSON.stringify(lockfilePath)};
import { normalizePath } from ${JSON.stringify(join(installedCore, "../utils/paths.js"))};
import { getAgentDir } from ${JSON.stringify(join(installedCore, "../config.js"))};
`;
const scratch = await mkdtemp(join(tmpdir(), "agent-safe-source-probe-"));
try {
  const modulePath = join(scratch, "backend.ts");
  await writeFile(modulePath, imports + source.slice(begin, end), { mode: 0o600 });
  const { FileAuthStorageBackend } = await import(pathToFileURL(modulePath).href);
  await probeAuthDirectory(FileAuthStorageBackend);
  console.log("PASS: upstream source storage class + proper-lockfile 4.1.2, fixture-only");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
