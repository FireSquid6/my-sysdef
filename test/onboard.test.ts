import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../onboard.sh");

test("onboarding enrolls a new node and registers both reachable directions despite an offline peer", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-onboard-test-"));
  try {
    const bin = path.join(home, ".nix-profile/bin");
    const calls = path.join(home, "calls");
    fs.mkdirSync(bin, { recursive: true });
    fs.copyFileSync(script, path.join(home, "onboard.sh"));
    const roster = path.join(home, "onboard-hosts.txt");
    fs.writeFileSync(roster, "desktop firesquid\noffline firesquid\n");
    const key = "A".repeat(68);
    const mock = (name: string, body: string) =>
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    mock("id", "echo firesquid");
    mock("tailscale", `echo '{"Self":{"DNSName":"new-node.trex-city.ts.net."}}'`);
    mock("hc", "exit 99");
    mock("bash", `
      case "$3" in
        prepare) printf '%s\\n' '${key}' '${key}' ;;
        list) echo '{"machines":[]}' ;;
        trust|add) printf '%s %s %s\\n' "\$NODE" "$3" "$4" >> "$CALLS" ;;
        *) exit 99 ;;
      esac`);
    mock("ssh", `
      case "$*" in
        *-fN*) exit 0 ;;
        *"bash -c 'unset HC_SESSION;"*'--on offline'*) exit 1 ;;
        *'--on offline'*) echo 'Expected a Bash wrapper for the bootstrap command' >&2; exit 99 ;;
      esac
      while [ "$1" != bash ]; do shift; done
      NODE=desktop exec "$@"`);

    const result = Bun.spawnSync(["/bin/bash", "onboard.sh"], {
      cwd: home,
      env: { ...process.env, HOME: home, CALLS: calls, NODE: "new-node" },
    });
    expect(result.stderr.toString()).toContain("Could not prepare offline");
    expect(result.stderr.toString()).not.toContain("Expected a Bash wrapper");
    expect(result.exitCode).toBe(1);
    expect(fs.readFileSync(roster, "utf8").trimEnd()).toEndWith("new-node firesquid");
    expect(fs.readFileSync(calls, "utf8").trimEnd().split("\n")).toEqual([
      "desktop trust new-node.trex-city.ts.net",
      "new-node trust desktop.trex-city.ts.net",
      "desktop add new-node",
      "new-node add desktop",
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
