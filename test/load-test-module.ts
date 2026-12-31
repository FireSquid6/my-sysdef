import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// File imports avoid the data-URL length limit in the pinned Bun runtime.
export async function loadTestModule(source: string) {
  const directory = mkdtempSync(join(tmpdir(), "sysdef-test-module-"));
  try {
    const file = join(directory, "fixture.ts");
    writeFileSync(file, source);
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
