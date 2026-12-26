import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../nix-update.sh");

function update(fail = "", host = "desktop", refresh = true, explicitHost: string[] = [], platform = "Linux x86_64") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nix-update-test-"));
  try {
    const bin = path.join(home, ".nix-profile/bin");
    const calls = path.join(home, "calls");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "nix"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
if [[ "\${1:-}" == "$FAIL" ]]; then exit 7; fi
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "hostname"), '#!/usr/bin/env bash\nprintf "%s\\n" "$TEST_HOST"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "uname"), '#!/usr/bin/env bash\nprintf "%s\\n" "$TEST_PLATFORM"\n', { mode: 0o755 });
    const child = Bun.spawnSync(["bash", script, ...(refresh ? [] : ["--no-refresh"]), ...explicitHost, "--max-jobs", "2", "--cores", "20"], {
      cwd: home,
      env: { ...process.env, HOME: home, CALLS: calls, FAIL: fail, TEST_HOST: host, TEST_PLATFORM: platform },
    });
    return { code: child.exitCode, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").replaceAll(home, "$HOME").trim().split("\n") : [] };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe("Nix update script (mock Nix only)", () => {
  test("updates inputs, builds then upgrades the installed bundle", () => {
    const result = update();
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      "flake update",
      "build --no-link --max-jobs 2 --cores 20 .#desktop-apps",
      "profile upgrade --max-jobs 2 --cores 20 desktop-apps",
    ]);
  });
  test("applies a local fix without refreshing locked inputs", () => {
    expect(update("", "desktop", false)).toEqual({ code: 0, calls: [
      "build --no-link --max-jobs 2 --cores 20 .#desktop-apps",
      "profile upgrade --max-jobs 2 --cores 20 desktop-apps",
    ] });
  });
  test("selects the same shared configuration through the laptop profile", () => {
    expect(update("", "deisslaptop").calls).toEqual([
      "flake update",
      "build --no-link --max-jobs 2 --cores 20 .#deisslaptop-apps",
      "profile upgrade --max-jobs 2 --cores 20 deisslaptop-apps",
    ]);
  });
  test("builds and switches the minibox Home Manager configuration", () => {
    expect(update("", "minibox-one")).toEqual({ code: 0, calls: [
      "flake update",
      "build --no-link --max-jobs 2 --cores 20 .#herdr-core",
      'build --no-link --max-jobs 2 --cores 20 .#homeConfigurations."firesquid@minibox-one".activationPackage',
      "run --max-jobs 2 --cores 20 .#home-manager -- switch --flake .#firesquid@minibox-one --max-jobs 2 --cores 20",
      "build --max-jobs 2 --cores 20 --profile $HOME/.local/state/nix/profiles/herdr-core .#herdr-core",
    ] });
  });
  test("minibox can switch without refreshing inputs", () => {
    const result = update("", "minibox-one", false);
    expect(result.code).toBe(0);
    expect(result.calls.map((call) => call.split(" ")[0])).toEqual(["build", "build", "run", "build"]);
  });
  test("a failed minibox build never switches the configuration", () => {
    const result = update("build", "minibox-one");
    expect(result.code).toBe(7);
    expect(result.calls).toHaveLength(2);
  });
  test("selects mac-mini explicitly and never refreshes inputs", () => {
    expect(update("", "Jonathans-Mini", true, ["--host", "mac-mini"], "Darwin arm64")).toEqual({ code: 0, calls: [
      'build --no-link --no-update-lock-file --max-jobs 2 --cores 20 .#homeConfigurations."firesquid@mac-mini".activationPackage',
      "run --no-update-lock-file --max-jobs 2 --cores 20 .#home-manager -- switch --flake .#firesquid@mac-mini --no-update-lock-file --max-jobs 2 --cores 20",
    ] });
  });
  test("a failed mac-mini build does not switch", () => {
    const result = update("build", "Jonathans-Mini", true, ["--host", "mac-mini"], "Darwin arm64");
    expect(result.code).toBe(7);
    expect(result.calls).toHaveLength(1);
  });
  test("does not switch a Mac profile on Linux or infer it from a hostname", () => {
    expect(update("", "mac-mini")).toEqual({ code: 1, calls: [] });
    expect(update("", "desktop", true, ["--host", "mac-mini"])).toEqual({ code: 1, calls: [] });
    expect(update("", "desktop", true, ["--host", "unknown"])).toEqual({ code: 1, calls: [] });
  });
  test("does not guess a profile on an unknown host", () => {
    expect(update("", "other-host")).toEqual({ code: 1, calls: [] });
  });
  test("an input-update failure prevents building or upgrading", () => {
    expect(update("flake")).toEqual({ code: 7, calls: ["flake update"] });
  });
  test("a failed build never upgrades the profile", () => {
    const result = update("build");
    expect(result.code).toBe(7);
    expect(result.calls).toHaveLength(2);
  });
});
