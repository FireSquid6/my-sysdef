import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "./backup";

const directories: string[] = [];
const now = new Date("2026-01-01T03:00:00Z");
const uuid = "00000000-0000-0000-0000-000000000000";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "cfbdb-backup-test-"));
  directories.push(directory);
  for (let day = 1; day <= 31; day++) {
    const date = `202501${String(day).padStart(2, "0")}T030000000Z`;
    writeFileSync(join(directory, `cfbdb-auto-${date}-${uuid}.dump`), "previous backup");
  }
  writeFileSync(join(directory, "cfbdb-before-2002-repair-20261225.dump"), "manual snapshot");
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

test("publishes a private archive before rotating only the oldest automatic backups", () => {
  const directory = fixture();
  const commands: string[] = [];
  const destination = backup(directory, now, (command, args) => {
    commands.push(command);
    const temporary = args.at(-1)!;
    if (command === "pg_dump") writeFileSync(temporary, "verified archive");
    else expect(readFileSync(temporary, "utf8")).toBe("verified archive");
    expect(readdirSync(directory).filter((name) => name.endsWith(".dump"))).toHaveLength(32);
  });
  expect(commands).toEqual(["pg_dump", "pg_restore"]);
  expect(statSync(directory).mode & 0o777).toBe(0o700);
  expect(statSync(destination).mode & 0o777).toBe(0o600);
  const names = readdirSync(directory);
  expect(names.filter((name) => name.startsWith("cfbdb-auto-"))).toHaveLength(30);
  expect(names.some((name) => name.includes("20250101"))).toBe(false);
  expect(names.some((name) => name.includes("20250102"))).toBe(false);
  expect(names).toContain("cfbdb-before-2002-repair-20261225.dump");
  expect(names.some((name) => name.endsWith(".partial"))).toBe(false);
});

for (const failure of ["pg_dump", "pg_restore"]) {
  test(`${failure} failure preserves every previous backup and removes the partial archive`, () => {
    const directory = fixture();
    const before = readdirSync(directory).sort();
    expect(() => backup(directory, now, (command) => {
      if (command === failure) throw new Error("simulated command failure");
    })).toThrow("simulated command failure");
    expect(readdirSync(directory).sort()).toEqual(before);
  });
}
