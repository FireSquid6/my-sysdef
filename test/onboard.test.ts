import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const script = path.resolve(import.meta.dir, "../onboard.sh");
const machines = path.resolve(import.meta.dir, "../herdr/machines.json");

function onboard(
  stdin: string,
  check: (run: {
    roster: string;
    calls: string;
    stderr: string;
    exitCode: number;
    machines: () => any[];
    again: (stdin: string) => void;
  }) => void,
  { macApp = false } = {},
) {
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
    if (macApp) {
      const app = path.join(home, "Applications/Tailscale.app/Contents/MacOS");
      fs.mkdirSync(app, { recursive: true });
      fs.renameSync(path.join(bin, "tailscale"), path.join(app, "Tailscale"));
      mock("uname", "echo Darwin");
      for (const tool of ["dirname", "jq", "mktemp", "rmdir"]) {
        const executable = Bun.which(tool);
        if (!executable) throw new Error(`Required test tool not found: ${tool}`);
        fs.symlinkSync(executable, path.join(bin, tool));
      }
    }
    mock("hc", "exit 99");
    mock("ssh-keygen", "exit 99");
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

    mock("hostname", "echo Big-Box.local");
    fs.mkdirSync(path.join(home, "herdr"));
    fs.copyFileSync(machines, path.join(home, "herdr/machines.json"));

    const run = (input: string) => Bun.spawnSync(["/bin/bash", "onboard.sh"], {
      cwd: home, stdin: Buffer.from(input),
      env: {
        ...process.env, HOME: home, CALLS: calls, NODE: "new-node",
        PATH: macApp ? bin : process.env.PATH,
      },
    });
    const result = run(stdin);
    check({ roster, calls, stderr: result.stderr.toString(), exitCode: result.exitCode,
      machines: () => JSON.parse(fs.readFileSync(path.join(home, "herdr/machines.json"), "utf8")), again: run });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const existing = JSON.parse(fs.readFileSync(machines, "utf8"));

test("onboarding enrolls a new node and registers both reachable directions despite an offline peer", () => {
  onboard("", run => {
    expect(run.stderr).toContain("Could not prepare offline");
    expect(run.stderr).not.toContain("Expected a Bash wrapper");
    expect(run.stderr).toContain("No label, icon or color chosen for new-node");
    expect(run.exitCode).toBe(1);
    expect(run.machines()).toEqual(existing);
    expect(fs.readFileSync(run.roster, "utf8").trimEnd()).toEndWith("new-node firesquid");
    expect(fs.readFileSync(run.calls, "utf8").trimEnd().split("\n")).toEqual([
      "desktop trust new-node.trex-city.ts.net",
      "new-node trust desktop.trex-city.ts.net",
      "desktop add new-node",
      "new-node add desktop",
    ]);
  });
});

test("onboarding uses the macOS Tailscale app when the CLI is not on PATH", () => {
  onboard("", run => {
    expect(run.stderr).toContain("Could not prepare offline");
    expect(fs.readFileSync(run.roster, "utf8").trimEnd()).toEndWith("new-node firesquid");
    expect(fs.readFileSync(run.calls, "utf8")).toContain("desktop add new-node");
  }, { macApp: true });
});

test("onboarding asks how a new machine looks, rejects taken colors, and asks only once", () => {
  onboard("Big Box\nnope.svg\n1\nblue\n#7AA2F7\n#f7768e\n#AB12CD\n", run => {
    const added = { name: "new-node", aliases: ["big-box"], label: "Big Box", icon: "mods/tty-spaces/laptop.svg", color: "#ab12cd" };
    expect(run.machines()).toEqual([...existing, added]);
    run.again("Other\n1\n1\n");
    expect(run.machines()).toEqual([...existing, added]);
  });
});

test("blank answers use the machine name and server icon, and numbers pick suggested colors", () => {
  onboard("\n\n2\n", run => {
    expect(run.machines().at(-1)).toEqual({ name: "new-node", aliases: ["big-box"], label: "new-node", icon: "mods/workspace-chrome/server.svg", color: "#d46bff" });
  });
});
