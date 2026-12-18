#!/usr/bin/env bun
import os from "node:os";
import { CLIENTS, resolvePolicy, type Client, type Policy } from "./policy";

const HELP = `Usage:
  agent-safe <pi|claude|opencode> [--profile NAME] [--project-key KEY] [--model MODEL] [--explain]
  agent-safe doctor [pi|claude|opencode] [--profile NAME] [--project-key KEY]
  agent-safe approvals
  agent-safe auth prepare-opencode

Configuration: ~/.config/agent-safe/config.toml (OS account home, never repository/env).
--model selects only an exact model allowed by trusted clients configuration.
--explain reads no credentials, starts no client and creates no session.
Linux only; unsupported native authentication/enforcement fails closed.
`;
export interface Arguments {
  command: "launch" | "doctor" | "approvals" | "prepare-opencode" | "help";
  client: Client;
  profile?: string;
  projectKey?: string;
  model?: string;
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
  if (command === "auth") {
    if (args.length !== 1 || args[0] !== "prepare-opencode")
      throw Error("auth accepts only prepare-opencode, with no flags");
    return { ...result, command: "prepare-opencode", client: "opencode" };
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
    if (
      flag !== "--profile" &&
      flag !== "--project-key" &&
      !(flag === "--model" && result.command === "launch")
    )
      throw Error(
        `Unsupported option: ${flag}; client flags are not forwarded`,
      );
    const value = args.shift();
    if (!value || value.startsWith("-") || /[\x00-\x1f\x7f]/.test(value))
      throw Error(`${flag} needs a value`);
    if (flag === "--profile") result.profile = value;
    else if (flag === "--model") result.model = value;
    else result.projectKey = value;
  }
  return result;
}
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
/** Packaged trusted code only. No command-line/environment module or tool injection. */
export interface CLIRuntime {
  platform: string;
  account: { home: string; uid: number };
  cwd(): string;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Nonsecret inspection: exact package/helper pins, roots, provenance and exceptions.
   * Must not create sessions, GC roots or read auth; unresolved roots must be explicit. */
  inspect(policy: Policy): Promise<Record<string, unknown>>;
  /** Actual namespace/seccomp/resource/closure/native-auth checks, never client startup. */
  doctor(policy: Policy): Promise<Check[]>;
  /** Owns resolver roots, private registry, engine, PTY, signals and whole-scope cleanup.
   * Only native auth is permitted; fixture auth is not a production fallback. */
  launch(policy: Policy): Promise<number>;
  /** Host-only registry/socket UI; no sandbox authority or arbitrary socket option. */
  approvals(): Promise<number>;
  /** Explicit host-TTY confirmation; named native setup metadata only, never migration/login. */
  prepareOpencode(): Promise<number>;
}
export const RELEASE_BLOCKERS = [
  "Production native authentication must pass its supported-route gate; no API-key or fixture fallback.",
  "Concrete root credential/worker assembly and GitHub account-source parity require separate acceptance; source invocation is not a production launcher.",
];
export async function runCLI(
  argv: string[],
  runtime: CLIRuntime,
): Promise<number> {
  const args = parseArguments(argv);
  if (args.command === "help") {
    runtime.stdout(HELP);
    return 0;
  }
  if (runtime.platform !== "linux")
    throw Error(
      "Platform: only verified Linux enforcement is supported; no macOS launch or fallback",
    );
  if (args.command === "approvals") return runtime.approvals();
  if (args.command === "prepare-opencode") return runtime.prepareOpencode();
  const policy = resolvePolicy({
    home: runtime.account.home,
    uid: runtime.account.uid,
    cwd: runtime.cwd(),
    client: args.client,
    profile: args.profile,
    projectKey: args.projectKey,
    model: args.model,
  });
  if (args.explain) {
    runtime.stdout(
      JSON.stringify(
        { ...policy, runtime: await runtime.inspect(policy) },
        null,
        2,
      ) + "\n",
    );
    return 0;
  }
  for (const warning of policy.warnings)
    runtime.stderr(`Warning: ${JSON.stringify(warning)}\n`);
  const checks = await runtime.doctor(policy);
  if (!checks.length)
    throw Error(
      "Preflight: packaged runtime returned no enforcement checks; no client started",
    );
  checks.push({
    name: "trusted model route",
    ok: policy.route !== null,
    detail:
      policy.route?.source ??
      "configure trusted clients provider/model route first",
  });
  const ready = checks.every((check) => check.ok);
  if (args.command === "doctor") {
    runtime.stdout(JSON.stringify({ ready, policy, checks }, null, 2) + "\n");
    return ready ? 0 : 1;
  }
  if (!ready)
    throw Error(
      `Preflight refused: ${checks
        .filter((check) => !check.ok)
        .map((check) => `${check.name}: ${check.detail}`)
        .join("; ")}. No client started; run doctor.`,
    );
  return runtime.launch(policy);
}

/** Source invocation is intentionally not a production tool resolver. Use the Nix entrypoint. */
export async function main(argv: string[]): Promise<number> {
  const user = os.userInfo();
  return runCLI(argv, {
    platform: process.platform,
    account: { home: user.homedir, uid: user.uid },
    cwd: () => process.cwd(),
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    inspect: async () => ({
      status: "unpackaged; not a validated runnable sandbox",
      blockers: RELEASE_BLOCKERS,
      roots: null,
      reason:
        "Use the immutable Nix entrypoint for actual package/helper provenance.",
    }),
    doctor: async () => [
      {
        name: "packaged runtime",
        ok: false,
        detail:
          "Use nix run .#agent-safe; source invocation cannot discover host tools from PATH/environment.",
      },
    ],
    launch: async () => {
      throw Error("Packaged runtime required; no client started");
    },
    approvals: async () => {
      throw Error("Packaged host approval service required; no decision made");
    },
    prepareOpencode: async () => {
      throw Error(
        "Packaged named OpenCode preparation required; no metadata or native store changed",
      );
    },
  });
}
if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `agent-safe: ${JSON.stringify(error instanceof Error ? error.message : String(error))}\n`,
    );
    process.exitCode = 1;
  }
}
