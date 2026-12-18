import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BASE_PACKAGES,
  CLIENTS,
  contains,
  resolvePolicy,
} from "../scripts/agent-safe/policy";
import {
  main,
  parseArguments,
  RELEASE_BLOCKERS,
} from "../scripts/agent-safe/cli";

let fixture: string, home: string, project: string;
function directory(relative: string) {
  const result = path.join(home, relative);
  fs.mkdirSync(result, { recursive: true, mode: 0o700 });
  return result;
}
function config(content: string) {
  directory(".config/agent-safe");
  fs.writeFileSync(path.join(home, ".config/agent-safe/config.toml"), content, {
    mode: 0o600,
  });
}
function resolve(options: Partial<Parameters<typeof resolvePolicy>[0]> = {}) {
  return resolvePolicy({ home, cwd: project, client: "pi", ...options });
}
beforeEach(() => {
  fixture = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "agent-safe-"),
  );
  home = path.join(fixture, "home");
  project = directory("source/cool-project");
});
afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

const PROJECTS = `
[profiles.rust]
packages = ["bashInteractive", "cargo", "rustc"]
[projects.cool-project]
roots = ["~/source/cool-project", "~/worktrees/cool-project"]
profile = "rust"
allowed_profiles = ["rust", "default"]
documents_mode = "off"
[projects.notes]
roots = ["~/source/notes"]
profile = "default"
`;
function projects() {
  directory("worktrees/cool-project");
  directory("source/notes");
  config(PROJECTS);
}

describe("agent-safe trusted policy", () => {
  test("the shipped sample selects two profiles and validates without credentials", () => {
    directory("source/notes");
    config(
      fs.readFileSync(
        new URL("../docs/examples/agent-safe/config.toml", import.meta.url),
        "utf8",
      ),
    );
    expect(resolve().profile).toBe("rust");
    expect(resolve().github.repository).toBe("example/cool-project");
    expect(resolve().limits.linux_hard.memory_max).toBe("8G");
    expect(resolve({ cwd: path.join(home, "source/notes") }).profile).toBe(
      "default",
    );
  });
  test("missing config uses defaults without creating directories or sessions", () => {
    const policy = resolve();
    expect(policy.configPresent).toBe(false);
    expect(policy.project).toBe("cool-project");
    expect(policy.profile).toBe("default");
    expect(policy.packages).toEqual(BASE_PACKAGES);
    expect(policy.grants).toEqual([
      { path: project, mode: "rw", source: "launch directory" },
    ]);
    expect(policy.warnings).toHaveLength(2);
    expect(fs.existsSync(path.join(home, "documents"))).toBe(false);
    expect(fs.existsSync(path.join(home, "worktrees"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".config"))).toBe(false);
    expect(policy.limits.linux_hard).toEqual({
      cpu_quota_percent: 200,
      memory_max: "4G",
      memory_swap_max: "0",
      tasks_max: 256,
    });
    expect(policy.limits.macos_supervised.accept_supervised).toBe(false);
  });
  for (const client of CLIENTS) {
    test(`${client}: nested launch grants only cwd and shares the project worktrees key`, () => {
      directory("documents/nested");
      directory("worktrees/cool-project");
      const nested = directory("source/cool-project/deep/nested");
      const policy = resolve({ client, cwd: nested });
      expect(policy.grants.map((grant) => [grant.path, grant.mode])).toEqual([
        [nested, "rw"],
        [path.join(home, "documents"), "ro"],
        [path.join(home, "worktrees/cool-project"), "rw"],
      ]);
      expect(policy.project).toBe("cool-project");
      expect(policy.grants.some((grant) => grant.path === project)).toBe(false);
    });
    test(`${client}: two automatic mappings, worktree alias and allowed profile override`, () => {
      projects();
      expect(resolve({ client }).packages).toEqual([
        "bashInteractive",
        "cargo",
        "rustc",
      ]);
      expect(
        resolve({ client, cwd: path.join(home, "source/notes") }).profile,
      ).toBe("default");
      expect(
        resolve({ client, cwd: path.join(home, "worktrees/cool-project") })
          .project,
      ).toBe("cool-project");
      const selected = resolve({ client, profile: "default" });
      expect(selected.grants).toEqual(resolve({ client }).grants);
      expect(selected.limits).toEqual(resolve({ client }).limits);
      expect(selected.packages).toEqual(BASE_PACKAGES);
      expect(
        selected.grants.some(
          (grant) => grant.path === path.join(home, "documents"),
        ),
      ).toBe(false);
    });
  }
  test("matches components, not similarly named siblings", () => {
    projects();
    const sibling = directory("source/cool-project-old");
    expect(resolve({ cwd: sibling }).matchedRoot).toBeNull();
    expect(resolve({ cwd: sibling }).profile).toBe("default");
    expect(contains(project, sibling)).toBe(false);
  });
  test("most specific project replaces, rather than inherits, parent policy", () => {
    const nested = directory("source/cool-project/nested");
    const extra = directory("dataset");
    config(`
[profiles.rust]
packages = ["cargo"]
[projects.parent]
roots = ["~/source/cool-project"]
profile = "rust"
extra_grants = [{ path = "${extra}", mode = "ro" }]
[projects.child]
roots = ["~/source/cool-project/nested"]
profile = "default"
`);
    const policy = resolve({ cwd: nested });
    expect(policy.project).toBe("child");
    expect(policy.profile).toBe("default");
    expect(policy.grants.some((grant) => grant.path === extra)).toBe(false);
  });
  test("global limits → matched overrides; partial overrides retain other limits", () => {
    config(`
[limits.linux_hard]
cpu_quota_percent = 300
memory_max = "5G"
[projects.cool]
roots = ["~/source/cool-project"]
profile = "default"
[projects.cool.limits.linux_hard]
memory_max = "8G"
`);
    const policy = resolve();
    expect(policy.limits.linux_hard).toEqual({
      cpu_quota_percent: 300,
      memory_max: "8G",
      memory_swap_max: "0",
      tasks_max: 256,
    });
    expect(policy.decisions["limits.linux_hard.memory_max"]).toBe(
      "projects.cool.limits",
    );
    expect(policy.decisions["limits.linux_hard.cpu_quota_percent"]).toBe(
      "limits",
    );
  });
  test("registered projects cannot inherit global alternative profiles", () => {
    config(`
[defaults]
allowed_profiles = ["default", "rust"]
[profiles.rust]
packages = ["cargo"]
[projects.cool]
roots = ["~/source/cool-project"]
profile = "default"
`);
    expect(() => resolve({ profile: "rust" })).toThrow("not allowed");
  });
  test("unmatched projects can select only globally registered alternatives", () => {
    config(
      '[defaults]\nallowed_profiles = ["default", "rust"]\n[profiles.rust]\npackages = ["cargo"]',
    );
    expect(resolve({ profile: "rust" }).packages).toEqual(["cargo"]);
    expect(() => resolve({ profile: "missing" })).toThrow("not allowed");
  });
  test("explicit outside-source key cannot select a different registered policy", () => {
    projects();
    const outside = directory("outside");
    expect(() => resolve({ cwd: outside })).toThrow("Outside source root");
    expect(() => resolve({ cwd: outside, projectKey: "cool-project" })).toThrow(
      "impersonate",
    );
    expect(resolve({ cwd: outside, projectKey: "external" }).profile).toBe(
      "default",
    );
    expect(() => resolve({ projectKey: "notes" })).toThrow("cannot switch");
  });
  for (const key of ["", ".", "..", "one/two", "one\\two", "bad\nkey"]) {
    test(`rejects invalid project key ${JSON.stringify(key)}`, () => {
      const outside = directory("outside");
      expect(() => resolve({ cwd: outside, projectKey: key })).toThrow();
    });
  }
  test("rejects filesystem root, home and source root launches", () => {
    for (const cwd of ["/", home, path.join(home, "source")])
      expect(() => resolve({ cwd })).toThrow();
  });
  test("rejects invalid/unknown config even in unmatched projects", () => {
    for (const content of [
      "not = [valid",
      '[path]\nsource_root = "~/other"',
      '[profiles.rust]\npackages = ["gh"]',
      '[profiles.rust]\npackages = ["foo; builtins.abort"]',
      "[profiles.rust]\npackages = []",
      "[limits.linux_hard]\ntasks_max = 0",
      '[limits.linux_hard]\nmemory_max = "0"',
      '[projects.unused]\nroots = []\nprofile = "default"',
      '[defaults]\nprofile = "missing"',
      '[github]\ndefault_branch_update = "allow"',
    ]) {
      config(content);
      expect(() => resolve()).toThrow();
    }
  });
  test("rejects a trusted config hardlink aliased into a writable project", () => {
    config("");
    const file = path.join(home, ".config/agent-safe/config.toml");
    fs.linkSync(file, path.join(project, "alias.toml"));
    expect(fs.statSync(file).nlink).toBe(2);
    expect(() => resolve()).toThrow("exactly one hard link");
  });
  test("rejects config symlinks and insecure permissions", () => {
    config("");
    const file = path.join(home, ".config/agent-safe/config.toml");
    fs.chmodSync(file, 0o666);
    expect(() => resolve()).toThrow("group/world-writable");
    fs.unlinkSync(file);
    const target = path.join(fixture, "outside-config");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, file);
    expect(() => resolve()).toThrow("Cannot read trusted config");
  });
  test("rejects symlinked trusted config parents even with no config", () => {
    directory("config-outside");
    fs.symlinkSync(
      path.join(home, "config-outside"),
      path.join(home, ".config"),
    );
    expect(() => resolve()).toThrow("Trusted config parent");
  });
  test("rejects duplicate canonical roots through aliases", () => {
    const alias = path.join(home, "alias");
    fs.symlinkSync(project, alias);
    config(
      `[projects.one]\nroots = ["${project}"]\nprofile = "default"\n[projects.two]\nroots = ["${alias}"]\nprofile = "default"`,
    );
    expect(() => resolve()).toThrow("Duplicate canonical");
  });
  test("default redirected documents require explicit configuration", () => {
    const external = directory("external-documents");
    fs.symlinkSync(external, path.join(home, "documents"));
    expect(() => resolve()).toThrow("Default root is redirected");
    config('[paths]\ndocuments = "~/documents"');
    expect(
      resolve().grants.some(
        (grant) => grant.path === external && grant.mode === "ro",
      ),
    ).toBe(true);
  });
  test("default redirected source root requires explicit configuration", () => {
    fs.renameSync(path.join(home, "source"), path.join(home, "actual-source"));
    fs.symlinkSync(path.join(home, "actual-source"), path.join(home, "source"));
    expect(() => resolve()).toThrow("Default root is redirected");
    config('[paths]\nsource_root = "~/source"');
    expect(resolve().cwd).toBe(path.join(home, "actual-source/cool-project"));
  });
  test("redirected per-project worktrees require an exact explicit path", () => {
    directory("worktrees");
    const external = directory("external-worktrees");
    fs.symlinkSync(external, path.join(home, "worktrees/cool-project"));
    expect(() => resolve()).toThrow(
      "Worktrees project directory is redirected",
    );
    config(
      '[projects.cool-project]\nroots = ["~/source/cool-project"]\nprofile = "default"\nworktrees = "~/external-worktrees"',
    );
    expect(resolve().grants.some((grant) => grant.path === external)).toBe(
      true,
    );
  });
  test("a nested worktree launch has one explicit baseline worktrees grant", () => {
    projects();
    const nested = directory("worktrees/cool-project/deep/nested");
    const policy = resolve({ cwd: nested });
    expect(policy.cwd).toBe(nested);
    expect(policy.grants).toEqual([
      {
        path: path.join(home, "worktrees/cool-project"),
        mode: "rw",
        source: "built-in defaults.worktrees",
      },
    ]);
  });
  test("rejects overlapping mounts, including a RW project under RO documents", () => {
    config('[paths]\ndocuments = "~/source"');
    expect(() => resolve()).toThrow("overlapping grants");
    config(
      '[projects.cool]\nroots = ["~/source/cool-project"]\nprofile = "default"\nextra_grants = [{ path = "~/source/cool-project", mode = "ro" }]',
    );
    expect(() => resolve()).toThrow("overlapping grants");
  });
  test("rejects grants covering protected config and auth paths", () => {
    directory(".config");
    directory(".pi/agent");
    for (const target of [
      home,
      path.join(home, ".config"),
      path.join(home, ".pi/agent"),
      "/nix",
      "/run",
    ]) {
      config(
        `[projects.cool]\nroots = ["~/source/cool-project"]\nprofile = "default"\nextra_grants = [{ path = "${target}", mode = "ro" }]`,
      );
      expect(() => resolve()).toThrow();
    }
  });
  test("regular-file extra grants are exact and client restrictions apply", () => {
    const file = path.join(home, "fixture.txt");
    fs.writeFileSync(file, "fixture");
    config(
      `[projects.cool]\nroots = ["~/source/cool-project"]\nprofile = "default"\nallowed_clients = ["pi"]\nextra_grants = [{ path = "~/fixture.txt", mode = "ro" }]`,
    );
    expect(resolve().grants).toContainEqual({
      path: file,
      mode: "ro",
      source: "projects.cool.extra_grants",
    });
    expect(() => resolve({ client: "claude" })).toThrow("not allowed");
  });
  test("reads config again rather than expanding a cached running policy", () => {
    const original = resolve();
    config('[paths]\ndocuments_mode = "off"');
    expect(resolve().decisions.documents).toContain("off");
    expect(original.decisions.documents).toContain("ro");
  });
  test("ignores repository policy and executable configuration", () => {
    fs.writeFileSync(
      path.join(project, "config.toml"),
      '[paths]\ndocuments = "/"',
    );
    fs.writeFileSync(
      path.join(project, "flake.nix"),
      'builtins.abort "must not evaluate"',
    );
    fs.writeFileSync(path.join(project, ".envrc"), "exit 1");
    expect(resolve().profile).toBe("default");
  });
  test("resolves GitHub policy and iOS declaration without claiming enforcement", () => {
    config(`
[github]
enabled = true
issues = "deny"
[projects.cool]
roots = ["~/source/cool-project"]
profile = "default"
[projects.cool.github]
repository = "example/cool"
issues = "ask"
[projects.cool.ios]
developer_dir = "/Applications/Xcode.app/Contents/Developer"
project = "Cool.xcodeproj"
scheme = "Cool"
`);
    const policy = resolve();
    expect(policy.github.enabled).toBe(true);
    expect(policy.github.issues).toBe("ask");
    expect(policy.github.default_branch_update).toBe("ask");
    expect(policy.ios?.scheme).toBe("Cool");
    expect(policy.capabilities).toEqual([]);
    expect(RELEASE_BLOCKERS.length).toBeGreaterThan(0);
  });
});

describe("agent-safe fail-closed entry point", () => {
  test("explain uses account home, not HOME/XDG_CONFIG_HOME, and creates no state", async () => {
    const user = os.userInfo();
    const account = spyOn(os, "userInfo").mockReturnValue({
      ...user,
      homedir: home,
    });
    const cwd = spyOn(process, "cwd").mockReturnValue(project);
    let output = "";
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      (chunk) => {
        output += chunk;
        return true;
      },
    );
    const environment = {
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    };
    process.env.HOME = fixture;
    process.env.XDG_CONFIG_HOME = fixture;
    try {
      const before = fs.readdirSync(home);
      expect(await main(["pi", "--explain"])).toBe(0);
      const result = JSON.parse(output);
      expect(result.config).toBe(
        path.join(home, ".config/agent-safe/config.toml"),
      );
      expect(result.runtime.status).toContain(
        "not a validated runnable sandbox",
      );
      expect(fs.readdirSync(home)).toEqual(before);
    } finally {
      for (const [key, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      stdout.mockRestore();
      cwd.mockRestore();
      account.mockRestore();
    }
  });
  for (const client of CLIENTS) {
    test(`${client} refuses launch and never creates session state`, async () => {
      const account = spyOn(os, "userInfo").mockReturnValue({
        ...os.userInfo(),
        homedir: home,
      });
      const cwd = spyOn(process, "cwd").mockReturnValue(project);
      const stderr = spyOn(process.stderr, "write").mockImplementation(
        () => true,
      );
      try {
        const before = fs.readdirSync(home);
        await expect(main([client])).rejects.toThrow("Preflight refused");
        expect(fs.readdirSync(home)).toEqual(before);
        await expect(main(["approvals"])).rejects.toThrow(
          "Packaged host approval service required",
        );
      } finally {
        stderr.mockRestore();
        cwd.mockRestore();
        account.mockRestore();
      }
    });
  }
});

describe("agent-safe CLI grammar", () => {
  test("narrow launch options and doctor selection", () => {
    expect(parseArguments(["pi", "--explain", "--profile", "rust"])).toEqual({
      command: "launch",
      client: "pi",
      explain: true,
      profile: "rust",
    });
    expect(parseArguments(["doctor", "opencode"]).client).toBe("opencode");
    expect(
      parseArguments(["claude", "--project-key", "external"]).projectKey,
    ).toBe("external");
    expect(parseArguments(["approvals"]).command).toBe("approvals");
  });
  for (const args of [
    ["pi", "--resume", "abc"],
    ["pi", "--config", "/tmp/config"],
    ["pi", "--profile"],
    ["pi", "--profile", "--explain"],
    ["pi", "--explain", "--explain"],
    ["pi", "--", "bash"],
    ["unknown"],
    ["doctor", "unknown"],
    ["doctor", "--explain"],
    ["approvals", "--approve-all"],
  ]) {
    test(`rejects ${args.join(" ")}`, () =>
      expect(() => parseArguments(args)).toThrow());
  }
});
