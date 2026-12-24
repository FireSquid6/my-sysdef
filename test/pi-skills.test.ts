import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

describe("Vendored Pi skills", () => {
  test("Matt Pocock skills are local rather than package-managed", () => {
    const settings = JSON.parse(read("pi/settings.json"));
    expect(settings.packages).not.toContain("npm:pi-matt-pocock-skills");
    for (const name of [
      "code-review", "domain-modeling", "grilling", "implement", "prototype",
      "research", "setup-matt-pocock-skills", "tdd", "to-spec", "to-tickets", "wayfinder",
    ]) {
      expect(read(`pi/skills/${name}/SKILL.md`)).toContain(`name: ${name}\n`);
    }
    expect(read("pi/skills/MATT-POCOCK-LICENSE")).toContain("MIT");
    expect(read("pi/skills/MATT-POCOCK-NOTICE")).toContain("mattpocock/skills");
    expect(read("pi/skills/tdd/tests.md")).not.toBeEmpty();
    expect(read("pi/skills/prototype/UI.md")).not.toBeEmpty();
    expect(read("pi/skills/domain-modeling/ADR-FORMAT.md")).not.toBeEmpty();
    expect(read("pi/skills/grilling/SKILL.md")).toContain("Ask up to 5 questions at once");
    expect(read("pi/skills/wayfinder/SKILL.md")).not.toContain("one question at a time");
  });
  test("Claude links the shared skills and their supporting files to Pi's copies", () => {
    for (const name of ["tdd", "code-review", "grilling", "to-spec"]) {
      expect(fs.realpathSync(path.join(root, "claude/skills", name))).toBe(
        path.join(root, "pi/skills", name),
      );
    }
    expect(fs.existsSync(path.join(root, "claude/skills/herdr-orchestration"))).toBe(false);
  });
  test("Herdr skill documents safe orchestration", () => {
    const content = read("pi/skills/herdr-orchestration/SKILL.md");
    expect(content).toMatch(/^---\nname: herdr-orchestration\ndescription: .+\n/);
    expect(content).toContain("hc --skill");
    expect(content).toContain("hc send --if idle");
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
  test("adm is the default for Linux desktop and mobile application work", () => {
    const content = read("pi/skills/adm/SKILL.md");
    expect(content).toMatch(/^---\nname: adm\ndescription: .+\n/);
    expect(content).toContain("desktop or mobile application");
    expect(content).toContain("Prefer adm by default, not as a hard");
    expect(content).toContain("Linux");
    for (const command of ["create", "exec", "screenshot", "click", "type", "key", "list", "view", "destroy"])
      expect(content).toContain(`adm ${command}`);
    expect(content).toContain("not app readiness, completion, or test success");
    expect(content).toContain("not an Android/iOS emulator");
    expect(content).toContain("display isolation, not a security sandbox");
    expect(content).toContain("only the workspace you created");
    const instructions = read("pi/AGENTS.md");
    expect(instructions).toContain("load the `adm` skill and use adm by default");
    expect(instructions).toContain("including the human desktop, are allowed");
    expect(instructions).not.toContain("never test by sending input to the human desktop");
    expect(read("nix/modules/files.nix")).toContain('(directories ../../pi/skills)');
  });
  test("AGS skill includes its versioned API references", () => {
    const content = read("pi/skills/ags/SKILL.md");
    expect(content).toMatch(/^---\nname: ags\ndescription: .+\n/);
    expect(content).toContain("references/current-api.md");
    expect(content).toContain("ags --version");
    expect(content).toContain("GJS");
    expect(read("pi/skills/ags/references/current-api.md")).toContain("https://aylur.github.io/ags/");
  });
});
