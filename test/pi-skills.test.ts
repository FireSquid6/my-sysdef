import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

describe("Vendored Pi skills", () => {
  test("Matt Pocock skills are local rather than package-managed", () => {
    const settings = JSON.parse(read("pi/settings.json"));
    expect(settings.packages).not.toContain("npm:pi-matt-pocock-skills");
    expect(read("pi/skills/MATT-POCOCK-LICENSE")).toContain("MIT");
  });
  test("every skill's frontmatter name matches its folder", () => {
    const skills = fs.readdirSync(path.join(root, "pi/skills"), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(root, "pi/skills", entry.name, "SKILL.md")));
    expect(skills.length).toBeGreaterThan(10);
    for (const { name } of skills) expect(read(`pi/skills/${name}/SKILL.md`)).toMatch(new RegExp(`^---\nname: ${name}\ndescription: .+\n`));
  });
  test("Claude links the shared skills and their supporting files to Pi's copies", () => {
    for (const name of ["tdd", "code-review", "grilling", "to-spec"]) {
      expect(fs.realpathSync(path.join(root, "claude/skills", name))).toBe(
        path.join(root, "pi/skills", name),
      );
    }
    expect(fs.existsSync(path.join(root, "claude/skills/herdr-orchestration"))).toBe(false);
  });
  test("Pi delegates through Herdr and rejects invalid task names before launching", () => {
    const settings = JSON.parse(read("pi/settings.json"));
    expect(settings.packages).not.toContain("npm:@tintinweb/pi-subagents");
    const script = path.join(root, "scripts/herdr-delegate.ts");
    const invalid = Bun.spawnSync([process.execPath, script, "same", "pi-one-two-three", "brief"]);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr.toString()).toContain("one or two words");
    const noParent = Bun.spawnSync([process.execPath, script, "same", "pi-review", "brief"], {
      env: { ...process.env, HC_TERMINAL_ID: "" },
    });
    expect(noParent.exitCode).toBe(1);
    expect(noParent.stderr.toString()).toContain("from a Herdr terminal");
  });
});
