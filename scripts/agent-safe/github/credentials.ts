import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { Credential } from "./git";
import { assertHostWorkerBounds } from "./bounds";
import { readBoundedBody } from "./streams";
import { assertImmutableGithubCode } from "./trusted";

export function parseGhCredential(answer: string): {
  username: string;
  password: string;
} {
  if (answer.length > 65536) throw Error("Host credential response limit");
  const lines = answer.endsWith("\n") ? answer.slice(0, -1) : answer;
  const entries = lines.split("\n").map((line) => {
    const offset = line.indexOf("=");
    return [line.slice(0, offset), line.slice(offset + 1)];
  });
  const values = Object.fromEntries(entries);
  if (
    Object.keys(values).sort().join(",") !==
      "host,password,protocol,username" ||
    entries.length !== 4 ||
    values.protocol !== "https" ||
    values.host !== "github.com" ||
    !values.username ||
    /[\x00-\x20\x7f:]/.test(values.username) ||
    !values.password ||
    /[\r\n\0]/.test(values.password)
  )
    throw Error("Unsupported host credential response");
  return { username: values.username, password: values.password };
}
// Runtime host-only adapter. Tests never call authenticated host gh.
export function ghCredential(options: {
  gh: string;
  configDirectory: string;
  cwd: string;
  account?: string;
  keyringSocket?: string;
}): () => Promise<Credential> {
  if (
    options.account !== undefined &&
    (!options.account ||
      options.account.length > 256 ||
      /[\r\n\0]/.test(options.account))
  )
    throw Error("Invalid launch GitHub account");
  let account = options.account;
  if (
    ![options.gh, options.configDirectory, options.cwd].every(
      (value) => path.isAbsolute(value) && !/[\r\n\0]/.test(value),
    )
  )
    throw Error("Trusted absolute gh/config/worker paths required");
  for (const file of [options.configDirectory, options.cwd]) {
    const stat = fs.lstatSync(file);
    if (
      !stat.isDirectory() ||
      fs.realpathSync(file) !== file ||
      stat.uid !== process.getuid!() ||
      stat.mode & 0o022
    )
      throw Error("Unsafe host gh/worker directory");
  }
  for (const name of ["hosts.yml", "config.yml"]) {
    const file = path.join(options.configDirectory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && name === "config.yml") continue;
    if (
      !stat ||
      !stat.isFile() ||
      stat.uid !== process.getuid!() ||
      stat.nlink !== 1 ||
      stat.mode & 0o022 ||
      fs.realpathSync(file) !== file
    )
      throw Error("Unsafe host gh credential/config file");
  }
  if (options.keyringSocket) {
    const expected = `/run/user/${process.getuid!()}/bus`;
    if (options.keyringSocket !== expected)
      throw Error("Only the host account session keyring bus is supported");
    const bus = fs.lstatSync(expected),
      runtime = fs.lstatSync(path.dirname(expected));
    if (
      !bus.isSocket() ||
      bus.uid !== process.getuid!() ||
      !runtime.isDirectory() ||
      runtime.uid !== process.getuid!() ||
      runtime.mode & 0o022
    )
      throw Error("Unsafe host keyring bus");
  }
  const env = {
    PATH: path.dirname(options.gh),
    HOME: options.cwd,
    GH_CONFIG_DIR: options.configDirectory,
    GH_HOST: "github.com",
    GH_PROMPT_DISABLED: "1",
    GH_PAGER: "cat",
    GH_NO_UPDATE_NOTIFIER: "1",
    ...(options.keyringSocket
      ? {
          DBUS_SESSION_BUS_ADDRESS: `unix:path=${options.keyringSocket}`,
          XDG_RUNTIME_DIR: path.dirname(options.keyringSocket),
        }
      : {}),
    LANG: "C",
  };
  function invoke(args: string[], input?: string): string {
    const result = spawnSync(options.gh, args, {
      cwd: options.cwd,
      env,
      input,
      timeout: 10000,
      maxBuffer: 65536,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (result.error || result.status !== 0)
      throw Error("Host GitHub authentication unavailable");
    return result.stdout.toString("utf8");
  }
  return async () => {
    assertImmutableGithubCode();
    assertHostWorkerBounds();
    // A token can authenticate a different active account; verify every credential acquisition.
    let status: {
      hosts?: Record<
        string,
        { active?: boolean; login?: string; state?: string }[]
      >;
    };
    try {
      status = JSON.parse(
        invoke([
          "auth",
          "status",
          "--active",
          "--hostname",
          "github.com",
          "--json",
          "hosts",
        ]),
      );
    } catch {
      throw Error("Cannot verify active host GitHub account");
    }
    const active = status.hosts?.["github.com"]?.filter(
      (entry) => entry.active,
    );
    if (
      active?.length !== 1 ||
      typeof active[0]?.login !== "string" ||
      !active[0].login ||
      /[\r\n\0]/.test(active[0].login) ||
      (account !== undefined && active[0].login !== account) ||
      active[0]?.state !== "success"
    )
      throw Error("Active GitHub account changed/unverified");
    account ??= active[0]!.login!;
    const answer = invoke(
      ["auth", "git-credential", "get"],
      `protocol=https\nhost=github.com\nusername=${account}\n\n`,
    );
    const values = parseGhCredential(answer);
    // Bind the exact returned token, not merely a status lookup performed before a possible account switch.
    try {
      const response = await fetch("https://api.github.com/user", {
        headers: {
          authorization: `Bearer ${values.password}`,
          "user-agent": "agent-safe-host-credential",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw Error("Credential identity denied");
      }
      const user = JSON.parse(
        (await readBoundedBody(response.body, 65536)).toString("utf8"),
      );
      if (user.login !== account) throw Error("Credential identity changed");
    } catch {
      throw Error("Exact host credential account unverified");
    }
    return { account, username: values.username, password: values.password };
  };
}
