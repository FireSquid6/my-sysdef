#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { CLIENTS, resolvePolicy, type Client, type Policy } from "./policy";

const HELP = `Usage:
  agent-safe <pi|claude|opencode> [--profile NAME] [--project-key KEY] [--explain]
  agent-safe doctor [pi|claude|opencode] [--profile NAME] [--project-key KEY]
  agent-safe approvals

Configuration: ~/.config/agent-safe/config.toml (host account home, not $HOME).
--explain prints resolved policy as JSON, without creating a session or reading auth.
This development milestone does not launch clients. Unverified enforcement fails closed.
`;
export interface Arguments {
  command: "launch" | "doctor" | "approvals" | "help";
  client: Client;
  profile?: string;
  projectKey?: string;
  explain: boolean;
}
export function parseArguments(argv: string[]): Arguments {
  const result: Arguments = { command: "launch", client: "pi", explain: false };
  const args = [...argv];
  const command = args.shift();
  if (command === "--help" || command === "-h" || command === undefined) {
    if (args.length) throw Error("--help does not accept arguments");
    return { ...result, command: "help" };
  }
  if (command === "doctor") {
    result.command = "doctor";
    if (CLIENTS.includes(args[0] as Client))
      result.client = args.shift() as Client;
  } else if (command === "approvals") {
    if (args.length) throw Error("approvals does not accept arguments");
    return { ...result, command: "approvals" };
  } else if (CLIENTS.includes(command as Client))
    result.client = command as Client;
  else throw Error(`Unknown command: ${command}`);
  const seen = new Set<string>();
  while (args.length) {
    const flag = args.shift()!;
    if (seen.has(flag)) throw Error(`Duplicate option: ${flag}`);
    seen.add(flag);
    if (flag === "--explain" && result.command === "launch") {
      result.explain = true;
      continue;
    }
    if (flag !== "--profile" && flag !== "--project-key")
      throw Error(
        `Unsupported option: ${flag}; client flags are not forwarded`,
      );
    const value = args.shift();
    if (!value || value.startsWith("-") || /[\x00-\x1f\x7f]/.test(value))
      throw Error(`${flag} needs a value`);
    if (flag === "--profile") result.profile = value;
    else result.projectKey = value;
  }
  return result;
}
export const RELEASE_BLOCKERS = [
  "Audited package resolver is available; launcher/session closure wiring is not yet implemented.",
  "Linux namespace/seccomp boundary, isolated PTY and verified hard cgroup lifecycle are not implemented.",
  "Native-auth adapters, restricted authenticated networking and exact conversation resume are not implemented.",
  "Host-only approvals, race-safe reads and session-grant restarts are not implemented.",
  "Scoped GitHub/Git transport using existing host credentials is not implemented.",
  "Native macOS isolation, supervised budgets and iOS broker are deferred to the Mac handoff.",
];
interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
function commandCheck(program: string, args: string[], name: string): Check {
  const executable = Bun.which(program);
  if (!executable)
    return {
      name,
      ok: false,
      detail: `Install ${program} through Nix or the platform's required host services.`,
    };
  const result = spawnSync(executable, args, {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 64 * 1024,
    env: {
      PATH: process.env.PATH,
      HOME: os.userInfo().homedir,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    name,
    ok: result.status === 0,
    detail:
      result.status === 0
        ? executable
        : `${program} probe failed (${result.error?.message ?? `exit ${result.status}`}): ${result.stderr.trim()}`,
  };
}
export function doctor(policy: Policy): Check[] {
  const checks: Check[] = [
    {
      name: "trusted policy",
      ok: true,
      detail: policy.configPresent
        ? policy.config
        : "Built-in defaults (config missing)",
    },
  ];
  const architecture =
    process.arch === "arm64"
      ? "aarch64"
      : process.arch === "x64"
        ? "x86_64"
        : process.arch;
  const platform = `${architecture}-${process.platform === "darwin" ? "darwin" : process.platform}`;
  checks.push({
    name: "profile platform",
    ok: !policy.platforms.length || policy.platforms.includes(platform),
    detail: platform,
  });
  checks.push(
    commandCheck(
      "nix",
      ["--version"],
      "Nix executable (not closure validation)",
    ),
  );
  if (process.platform === "linux") {
    const controllersFile = "/sys/fs/cgroup/cgroup.controllers";
    let controllers: string[] = [];
    try {
      controllers = fs
        .readFileSync(controllersFile, "utf8")
        .trim()
        .split(/\s+/);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    checks.push({
      name: "cgroup v2 controllers (not delegation)",
      ok: ["cpu", "memory", "pids"].every((controller) =>
        controllers.includes(controller),
      ),
      detail:
        controllers.join(" ") ||
        "Missing cgroup v2; require cpu, memory and pids controllers.",
    });
    checks.push(
      commandCheck(
        "bwrap",
        ["--version"],
        "Bubblewrap executable (not isolation validation)",
      ),
    );
    checks.push(
      commandCheck(
        "systemctl",
        ["--user", "show-environment"],
        "systemd user manager (not resource verification)",
      ),
    );
    if (policy.capabilities.includes("ios_simulator"))
      checks.push({
        name: "iOS profile",
        ok: false,
        detail:
          "iOS Simulator requires validated native Apple silicon macOS; no Linux fallback.",
      });
  } else {
    checks.push({
      name: "native platform enforcement",
      ok: false,
      detail:
        "No validated native backend. See docs/agent-safe-macos-handoff.md.",
    });
  }
  for (const detail of RELEASE_BLOCKERS)
    checks.push({ name: "release gate", ok: false, detail });
  return checks;
}

export function main(argv: string[]): number {
  const args = parseArguments(argv);
  if (args.command === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.command === "approvals")
    throw Error(
      "Approval service is not implemented; no session or grant was created.",
    );
  const policy = resolvePolicy({
    home: os.userInfo().homedir,
    cwd: process.cwd(),
    client: args.client,
    profile: args.profile,
    projectKey: args.projectKey,
  });
  if (args.explain) {
    process.stdout.write(
      JSON.stringify(
        {
          status: "policy-only; not a validated runnable sandbox",
          ...policy,
          blockers: RELEASE_BLOCKERS,
        },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }
  for (const warning of policy.warnings)
    process.stderr.write(`Warning: ${JSON.stringify(warning)}\n`);
  if (args.command === "doctor") {
    const checks = doctor(policy);
    process.stdout.write(
      JSON.stringify(
        { ready: checks.every((check) => check.ok), policy, checks },
        null,
        2,
      ) + "\n",
    );
    return checks.every((check) => check.ok) ? 0 : 1;
  }
  throw Error(
    `Launch refused: ${RELEASE_BLOCKERS.slice(0, -1).join(" ")} No client was started. Use --explain or doctor.`,
  );
}
if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `agent-safe: ${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`,
    );
    process.exitCode = 1;
  }
}
