import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const automaticBackup = /^cfbdb-auto-\d{8}T\d{9}Z-[0-9a-f-]{36}\.dump$/;
const executeCommand = (command: string, args: string[]) => {
  execFileSync(command, args, { stdio: "pipe" });
};

export function backup(
  directory: string,
  now = new Date(),
  execute = executeCommand,
): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const timestamp = now.toISOString().replace(/[-:.]/g, "");
  const name = `cfbdb-auto-${timestamp}-${randomUUID()}.dump`;
  const destination = join(directory, name);
  const temporary = join(directory, `.${name}.partial`);
  writeFileSync(temporary, "", { flag: "wx", mode: 0o600 });

  try {
    execute("pg_dump", [
      "--host=/archive/postgresql/socket",
      "--username=firesquid",
      "--dbname=cfbdb",
      "--no-password",
      "--format=custom",
      "--file", temporary,
    ]);
    execute("pg_restore", ["--list", temporary]);
    renameSync(temporary, destination);

    // Only this automatic namespace is rotated; manual repair snapshots are permanent.
    const expired = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && automaticBackup.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(30);
    for (const filename of expired) rmSync(join(directory, filename), { force: true });
    return destination;
  } finally {
    rmSync(temporary, { force: true });
  }
}

if (import.meta.main) {
  console.log(`Backup complete: ${backup("/archive/postgresql/backups")}`);
}
