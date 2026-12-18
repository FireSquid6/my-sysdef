import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { assertHostWorkerBounds } from "./bounds";

type Tools = Record<
  "bun" | "gh" | "python" | "dbus" | "gdbus" | "keyring" | "secretTool" |
  "systemdRun" | "systemctl" | "env", string
>;
const nativeBwrap = "/usr/bin/bwrap";
const nativeSha = "523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6";

export function verifyNativeBwrap(): void {
  const stat = fs.lstatSync(nativeBwrap);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o7777) !== 0o755 ||
      createHash("sha256").update(fs.readFileSync(nativeBwrap)).digest("hex") !== nativeSha)
    throw Error("Required root-owned native bwrap 0.11.1 hash/mode mismatch; no fallback");
}

export function runKeyringFixture(toolsFile: string): string {
  const tools: Tools = JSON.parse(fs.readFileSync(toolsFile, "utf8"));
  const unit = `agent-safe-keyring-${randomUUID()}.service`;
  const result = spawnSync(tools.systemdRun, [
    "--user", "--quiet", "--wait", "--pipe", "--collect", `--unit=${unit}`,
    "--property=CPUQuota=100%", "--property=MemoryMax=1G", "--property=MemorySwapMax=0",
    "--property=TasksMax=128", "--property=RuntimeMaxSec=120", "--property=TimeoutStopSec=5",
    "--property=KillMode=control-group", "--property=UMask=0077", "--property=WorkingDirectory=/",
    tools.env, "-i", "HOME=/nonexistent", "PATH=", "LANG=C.UTF-8",
    tools.bun, "--no-env-file", `--config=${path.dirname(toolsFile)}/bunfig.toml`,
    import.meta.path, toolsFile, "--worker",
  ], {
    env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}`, PATH: "", LANG: "C.UTF-8" },
    encoding: "utf8", maxBuffer: 65536, timeout: 140000,
  });
  // The independent service lifetime also covers a killed or blocked controller.
  const cleanup = spawnSync(tools.systemctl, ["--user", "stop", unit], {
    env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}`, PATH: "", LANG: "C.UTF-8" },
    encoding: "utf8", timeout: 10000, maxBuffer: 65536,
  });
  if (cleanup.error) throw Error("Cannot synchronize fixture unit cleanup");
  if (result.error || result.status !== 0)
    throw Error(`Private native keyring fixture failed: ${result.stderr || result.error?.message}`);
  const reports = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  if (reports.length !== 2 || reports[1].credentialFieldsVerified !== true)
    throw Error("Private keyring proof missing");
  const events = `/sys/fs/cgroup${reports[0].bounds.cgroup}/cgroup.events`;
  if (fs.existsSync(events) && !/^populated 0$/m.test(fs.readFileSync(events, "utf8")))
    throw Error("Fixture cgroup still contains processes after cleanup");
  return result.stdout;
}

function worker(toolsFile: string): void {
  const bounds = assertHostWorkerBounds({ cpuPercent: 100, memoryBytes: 1024 ** 3, tasks: 128 });
  verifyNativeBwrap();
  const tools: Tools = JSON.parse(fs.readFileSync(toolsFile, "utf8"));
  const uid = process.getuid!();
  const result = spawnSync(nativeBwrap, [
    "--unshare-all", "--die-with-parent", "--new-session",
    "--ro-bind", "/nix/store", "/nix/store", "--proc", "/proc", "--dev", "/dev",
    "--tmpfs", "/tmp", "--tmpfs", "/run", "--dir", `/run/user/${uid}`,
    "--dir", "/home/fixture", "--dir", "/etc", "--clearenv",
    "--setenv", "HOME", "/home/fixture", "--setenv", "XDG_RUNTIME_DIR", `/run/user/${uid}`,
    "--setenv", "XDG_CONFIG_HOME", "/home/fixture/.config",
    "--setenv", "XDG_DATA_HOME", "/home/fixture/.local/share",
    "--setenv", "XDG_CACHE_HOME", "/home/fixture/.cache", "--setenv", "LANG", "C.UTF-8",
    "--chdir", "/home/fixture", tools.python, "-I", "-S",
    `${import.meta.dir}/keyring-fixture.py`, toolsFile,
  ], { env: {}, encoding: "utf8", maxBuffer: 65536 });
  if (result.error || result.status !== 0)
    throw Error(`Namespace keyring failure: ${result.stderr || result.error?.message}`);
  console.log(JSON.stringify({ bounds, nativeBwrap: nativeSha }));
  process.stdout.write(result.stdout);
}

if (import.meta.main) {
  if (process.argv.length === 4 && process.argv[3] === "--worker") worker(process.argv[2]!);
  else if (process.argv.length === 3) process.stdout.write(runKeyringFixture(process.argv[2]!));
  else throw Error("Usage: keyring-fixture.ts /nix/store/.../share/tools.json [--worker]");
}
