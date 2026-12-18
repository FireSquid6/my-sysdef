import fs from "node:fs";
import path from "node:path";

export const CLIENTS = ["pi", "claude", "opencode"] as const;
export type Client = (typeof CLIENTS)[number];
export type Mode = "ro" | "rw";
type Table = Record<string, unknown>;
export const BASE_PACKAGES = [
  "bashInteractive",
  "coreutils",
  "findutils",
  "gnugrep",
  "gnused",
  "gawk",
  "git",
  "ripgrep",
  "jq",
];
const HARD_LIMITS = {
  cpu_quota_percent: 200,
  memory_max: "4G",
  memory_swap_max: "0",
  tasks_max: 256,
};
const SUPERVISED_LIMITS = {
  accept_supervised: false,
  cpu_percent_budget: 200,
  memory_budget: "4G",
  tasks_budget: 256,
};
const GITHUB_DEFAULTS = {
  enabled: false,
  public_read: "allow",
  workspace_read: "allow",
  workspace_branch_push: "allow",
  issues: "allow",
  pull_requests: "allow",
  actions_view: "allow",
  workflow_definition_push: "ask",
  default_branch_update: "ask",
  other_private_read: "ask",
  other_repo_write: "ask",
};
export interface Grant {
  path: string;
  mode: Mode;
  source: string;
}
export interface ClientRoute {
  provider: "anthropic" | "openai-codex" | "openai";
  model: string;
  allowedModels: string[];
  authSource: "native_store" | "anthropic_api_key_env";
  outsideSecurestorageConfirmed: boolean;
  source: string;
}
export interface Policy {
  route: ClientRoute | null;
  client: Client;
  cwd: string;
  config: string;
  configPresent: boolean;
  project: string;
  matchedRoot: string | null;
  profile: string;
  packages: string[];
  platforms: string[];
  capabilities: string[];
  grants: Grant[];
  limits: {
    linux_hard: typeof HARD_LIMITS;
    macos_supervised: typeof SUPERVISED_LIMITS;
  };
  github: Table;
  ios: Table | null;
  authentication: string;
  decisions: Record<string, string>;
  warnings: string[];
}

function table(value: unknown, label: string): Table {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error(`${label} must be a table`);
  return value as Table;
}
function keys(value: Table, allowed: string[], label: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw Error(`Unknown setting ${label}.${key}`);
  }
}
function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value)) {
    throw Error(
      `${label} must be a nonempty string without control characters`,
    );
  }
  return value;
}
function modelName(value: unknown, label: string): string {
  const model = text(value, label);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(model))
    throw Error(
      `${label} must be an exact provider model ID, not a URL, path or flag`,
    );
  return model;
}
function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw Error(`${label} must be an array`);
  const result = value.map((item) => text(item, label));
  if (new Set(result).size !== result.length)
    throw Error(`${label} contains duplicates`);
  return result;
}
function choice(
  value: unknown,
  allowed: readonly string[],
  label: string,
): string {
  const result = text(value, label);
  if (!allowed.includes(result))
    throw Error(`${label} must be one of ${allowed.join(", ")}`);
  return result;
}
function boolean(value: unknown, label: string) {
  if (typeof value !== "boolean") throw Error(`${label} must be true or false`);
}
export function projectKey(value: unknown): string {
  const key = text(value, "project key");
  if (key === "." || key === ".." || /[/\\]/.test(key))
    throw Error("Invalid project key");
  return key;
}
export function contains(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}
function overlaps(first: string, second: string) {
  return contains(first, second) || contains(second, first);
}
function expand(value: unknown, home: string): string {
  const input = text(value, "path");
  const expanded =
    input === "~"
      ? home
      : input.startsWith("~/")
        ? path.join(home, input.slice(2))
        : input;
  if (!path.isAbsolute(expanded))
    throw Error(`Policy paths must be absolute or start with ~/: ${input}`);
  return path.normalize(expanded);
}
function canonical(input: string): string {
  try {
    return fs.realpathSync(input);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Resolve existing ancestors even for an omitted optional directory.
    const parent = path.dirname(input);
    if (parent === input) throw error;
    if (fs.lstatSync(input, { throwIfNoEntry: false }))
      throw Error(`Dangling symlink: ${input}`);
    return path.join(canonical(parent), path.basename(input));
  }
}
function configuredPath(
  value: unknown,
  home: string,
  explicit: boolean,
): string {
  const expanded = expand(value, home);
  const resolved = canonical(expanded);
  if (!explicit && expanded !== resolved) {
    throw Error(
      `Default root is redirected: ${expanded} -> ${resolved}; configure this path explicitly`,
    );
  }
  return resolved;
}
function limits(value: unknown, label: string): Table {
  const result = table(value, label);
  keys(result, ["linux_hard", "macos_supervised"], label);
  for (const [platform, settings] of Object.entries(result)) {
    const settingsTable = table(settings, `${label}.${platform}`);
    const defaults =
      platform === "linux_hard" ? HARD_LIMITS : SUPERVISED_LIMITS;
    keys(settingsTable, Object.keys(defaults), `${label}.${platform}`);
    for (const [key, setting] of Object.entries(settingsTable)) {
      const name = `${label}.${platform}.${key}`;
      if (key === "accept_supervised") boolean(setting, name);
      else if (key.includes("memory")) {
        if (
          typeof setting !== "string" ||
          !/^(0|[1-9][0-9]*[KMGT]?)$/.test(setting)
        )
          throw Error(`Invalid byte limit ${name}`);
        if (setting === "0" && key !== "memory_swap_max")
          throw Error(`${name} must be positive`);
      } else if (!Number.isSafeInteger(setting) || Number(setting) <= 0)
        throw Error(`${name} must be a positive integer`);
    }
  }
  return result;
}
function grants(value: unknown, label: string): Table[] {
  if (!Array.isArray(value)) throw Error(`${label} must be an array`);
  return value.map((item, index) => {
    const grant = table(item, `${label}[${index}]`);
    keys(grant, ["path", "mode"], label);
    text(grant.path, `${label}.path`);
    choice(grant.mode, ["ro", "rw"], `${label}.mode`);
    return grant;
  });
}
function github(value: unknown, label: string): Table {
  const result = table(value, label);
  keys(
    result,
    [
      ...Object.keys(GITHUB_DEFAULTS),
      "repository",
      "extra_protected_branches",
      "directory_grants",
    ],
    label,
  );
  for (const [key, setting] of Object.entries(result)) {
    if (key === "enabled") boolean(setting, `${label}.${key}`);
    else if (key === "repository") {
      if (
        !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(
          text(setting, `${label}.${key}`),
        )
      )
        throw Error(`Invalid ${label}.repository`);
    } else if (key === "extra_protected_branches")
      strings(setting, `${label}.${key}`);
    else if (key === "directory_grants") {
      if (!Array.isArray(setting))
        throw Error(`${label}.directory_grants must be an array`);
      for (const entry of setting) {
        const grant = table(entry, `${label}.directory_grants`);
        keys(
          grant,
          ["root", "repository", "capabilities"],
          `${label}.directory_grants`,
        );
        text(grant.root, "directory grant root");
        github({ repository: grant.repository }, label);
        const capabilities = strings(
          grant.capabilities,
          "directory grant capabilities",
        );
        if (!capabilities.length)
          throw Error("Directory grant capabilities cannot be empty");
        for (const capability of capabilities)
          choice(
            capability,
            [
              "read",
              "workspace_branch_push",
              "issues",
              "pull_requests",
              "actions_view",
            ],
            "directory grant capability",
          );
      }
    } else choice(setting, ["allow", "ask", "deny"], `${label}.${key}`);
  }
  if (result.default_branch_update === "allow")
    throw Error(
      "default_branch_update cannot allow persistent updates; use ask or deny",
    );
  return result;
}
function ios(value: unknown, label: string): Table {
  const result = table(value, label);
  keys(result, ["developer_dir", "project", "workspace", "scheme"], label);
  for (const [key, setting] of Object.entries(result))
    text(setting, `${label}.${key}`);
  if (
    !result.developer_dir ||
    !result.scheme ||
    Boolean(result.project) === Boolean(result.workspace)
  ) {
    throw Error(
      `${label} requires developer_dir, scheme, and exactly one project or workspace`,
    );
  }
  return result;
}
function validate(raw: unknown): Table {
  const config = table(raw, "config");
  keys(
    config,
    [
      "paths",
      "defaults",
      "limits",
      "profiles",
      "projects",
      "github",
      "clients",
    ],
    "config",
  );
  if (config.clients !== undefined) {
    const clients = table(config.clients, "clients");
    keys(clients, [...CLIENTS], "clients");
    for (const [client, value] of Object.entries(clients)) {
      const label = `clients.${client}`;
      const route = table(value, label);
      keys(
        route,
        [
          "provider",
          "model",
          "allowed_models",
          ...(client !== "opencode" ? ["auth_source"] : []),
          ...(client === "claude" ? ["outside_securestorage_confirmed"] : []),
        ],
        label,
      );
      if (route.outside_securestorage_confirmed !== undefined)
        boolean(
          route.outside_securestorage_confirmed,
          `${label}.outside_securestorage_confirmed`,
        );
      choice(
        route.provider,
        client === "pi"
          ? ["anthropic", "openai-codex"]
          : client === "opencode"
            ? ["anthropic", "openai"]
            : ["anthropic"],
        `${label}.provider`,
      );
      if (route.auth_source !== undefined) {
        choice(
          route.auth_source,
          ["native_store", "anthropic_api_key_env"],
          `${label}.auth_source`,
        );
        if (
          route.auth_source === "anthropic_api_key_env" &&
          route.provider !== "anthropic"
        )
          throw Error(
            `${label}.auth_source environment key route requires Anthropic`,
          );
      }
      const models = strings(route.allowed_models, `${label}.allowed_models`);
      const model = modelName(route.model, `${label}.model`);
      for (const allowed of models)
        modelName(allowed, `${label}.allowed_models`);
      if (!models.includes(model))
        throw Error(`${label}.allowed_models must include model`);
    }
  }
  if (config.paths) {
    const paths = table(config.paths, "paths");
    keys(
      paths,
      [
        "source_root",
        "documents",
        "documents_mode",
        "worktrees_root",
        "worktrees_mode",
      ],
      "paths",
    );
    for (const [key, value] of Object.entries(paths)) {
      if (key.endsWith("_mode"))
        choice(
          value,
          key === "documents_mode" ? ["ro", "rw", "off"] : ["rw", "ro", "off"],
          `paths.${key}`,
        );
      else text(value, `paths.${key}`);
    }
  }
  if (config.defaults) {
    const defaults = table(config.defaults, "defaults");
    keys(
      defaults,
      ["profile", "allowed_profiles", "allowed_clients"],
      "defaults",
    );
    if (defaults.profile !== undefined)
      text(defaults.profile, "defaults.profile");
    if (defaults.allowed_profiles !== undefined)
      strings(defaults.allowed_profiles, "defaults.allowed_profiles");
    if (defaults.allowed_clients !== undefined)
      for (const client of strings(
        defaults.allowed_clients,
        "defaults.allowed_clients",
      ))
        choice(client, CLIENTS, "allowed client");
  }
  if (config.limits) limits(config.limits, "limits");
  if (config.github) github(config.github, "github");
  const profiles = table(config.profiles ?? {}, "profiles");
  for (const [name, value] of Object.entries(profiles)) {
    projectKey(name);
    const profile = table(value, `profiles.${name}`);
    keys(
      profile,
      ["packages", "platforms", "capabilities"],
      `profiles.${name}`,
    );
    const packages = strings(profile.packages, `profiles.${name}.packages`);
    if (!packages.length) throw Error(`Profile ${name} must contain packages`);
    for (const pkg of packages) {
      if (!/^[A-Za-z_][A-Za-z0-9_'-]*(\.[A-Za-z_][A-Za-z0-9_'-]*)*$/.test(pkg))
        throw Error(`Invalid Nix package attribute: ${pkg}`);
      if (pkg.split(".").includes("gh"))
        throw Error("The real gh cannot be selected; use the scoped broker");
    }
    if (profile.platforms !== undefined) {
      for (const platform of strings(profile.platforms, "profile platforms"))
        choice(
          platform,
          ["x86_64-linux", "aarch64-linux", "aarch64-darwin"],
          "profile platform",
        );
    }
    if (profile.capabilities !== undefined) {
      for (const capability of strings(
        profile.capabilities,
        "profile capabilities",
      ))
        choice(capability, ["ios_simulator"], "profile capability");
    }
  }
  const projects = table(config.projects ?? {}, "projects");
  for (const [key, value] of Object.entries(projects)) {
    projectKey(key);
    const project = table(value, `projects.${key}`);
    keys(
      project,
      [
        "roots",
        "profile",
        "allowed_profiles",
        "allowed_clients",
        "documents",
        "documents_mode",
        "worktrees",
        "worktrees_mode",
        "extra_grants",
        "limits",
        "github",
        "ios",
      ],
      `projects.${key}`,
    );
    if (!strings(project.roots, `projects.${key}.roots`).length)
      throw Error(`Project ${key} needs at least one root`);
    text(project.profile, `projects.${key}.profile`);
    for (const name of ["documents", "worktrees"])
      if (project[name] !== undefined) text(project[name], name);
    for (const name of ["documents_mode", "worktrees_mode"])
      if (project[name] !== undefined)
        choice(project[name], ["off", "ro", "rw"], name);
    if (project.allowed_profiles !== undefined)
      strings(project.allowed_profiles, "allowed_profiles");
    if (project.allowed_clients !== undefined)
      for (const client of strings(project.allowed_clients, "allowed_clients"))
        choice(client, CLIENTS, "allowed client");
    if (project.extra_grants !== undefined)
      grants(project.extra_grants, "extra_grants");
    if (project.limits !== undefined)
      limits(project.limits, `projects.${key}.limits`);
    if (project.github !== undefined)
      github(project.github, `projects.${key}.github`);
    if (project.ios !== undefined) ios(project.ios, `projects.${key}.ios`);
  }
  const available = new Set(["default", ...Object.keys(profiles)]);
  const defaults = table(config.defaults ?? {}, "defaults");
  for (const settings of [
    defaults,
    ...Object.values(projects).map((value) => table(value, "project")),
  ]) {
    const names = [
      settings.profile ?? "default",
      ...((settings.allowed_profiles ?? []) as string[]),
    ];
    for (const name of names)
      if (!available.has(String(name))) throw Error(`Unknown profile: ${name}`);
    if (
      settings.allowed_profiles &&
      !(settings.allowed_profiles as string[]).includes(
        String(settings.profile ?? "default"),
      )
    ) {
      throw Error("allowed_profiles must include the default profile");
    }
  }
  return config;
}

function readConfig(
  file: string,
  uid: number,
): { config: Table; present: boolean } {
  for (const parent of [path.dirname(path.dirname(file)), path.dirname(file)]) {
    const info = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (
      info &&
      (!info.isDirectory() || info.uid !== uid || info.mode & 0o022)
    ) {
      throw Error(
        `Trusted config parent must be an owned directory, not a symlink, and not group/world-writable: ${parent}`,
      );
    }
  }
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { config: validate({}), present: false };
    throw Error(
      `Cannot read trusted config ${file}: ${(error as Error).message}`,
    );
  }
  try {
    const info = fs.fstatSync(descriptor);
    if (!info.isFile() || info.uid !== uid || info.mode & 0o022)
      throw Error(
        `Config must be an owned regular file, not group/world-writable: ${file}`,
      );
    if (info.nlink !== 1)
      throw Error(
        "Trusted config must have exactly one hard link; aliases inside grants are forbidden",
      );
    if (info.size > 1024 * 1024) throw Error("Config exceeds 1 MiB");
    const config = validate(
      Bun.TOML.parse(fs.readFileSync(descriptor, "utf8")),
    );
    return { config, present: true };
  } finally {
    fs.closeSync(descriptor);
  }
}

export function resolvePolicy(options: {
  home: string;
  cwd: string;
  client: Client;
  profile?: string;
  projectKey?: string;
  model?: string;
  uid?: number;
}): Policy {
  if (options.projectKey !== undefined) projectKey(options.projectKey);
  const home = fs.realpathSync(options.home);
  const cwd = fs.realpathSync(options.cwd);
  if (!fs.statSync(cwd).isDirectory())
    throw Error("Launch path must be a directory");
  if (cwd === "/" || cwd === home)
    throw Error("Cannot grant the filesystem root or entire home");
  const configPath = path.join(home, ".config/agent-safe/config.toml");
  const { config, present } = readConfig(
    configPath,
    options.uid ?? process.getuid!(),
  );
  const selectedRoute = table(config.clients ?? {}, "clients")[options.client];
  let route: ClientRoute | null = null;
  if (selectedRoute !== undefined) {
    const settings = table(selectedRoute, `clients.${options.client}`);
    const allowedModels = [...(settings.allowed_models as string[])];
    const model =
      options.model === undefined
        ? String(settings.model)
        : modelName(options.model, "--model");
    if (!allowedModels.includes(model))
      throw Error(`Model ${model} is not allowed by clients.${options.client}`);
    route = {
      provider: settings.provider as ClientRoute["provider"],
      model,
      allowedModels,
      authSource: (settings.auth_source ??
        "native_store") as ClientRoute["authSource"],
      outsideSecurestorageConfirmed:
        settings.outside_securestorage_confirmed === true,
      source: `clients.${options.client}${options.model === undefined ? ".model" : ".allowed_models (validated --model)"}`,
    };
  } else if (options.model !== undefined)
    throw Error("--model requires a trusted clients route and allowed_models");
  const paths = table(config.paths ?? {}, "paths");
  const source = configuredPath(
    paths.source_root ?? "~/source",
    home,
    paths.source_root !== undefined,
  );
  if (cwd === source)
    throw Error("Launch from a project directory, not the source root itself");
  const projects = table(config.projects ?? {}, "projects");
  const registered: { key: string; root: string; settings: Table }[] = [];
  for (const [key, value] of Object.entries(projects)) {
    const settings = table(value, `projects.${key}`);
    for (const root of settings.roots as string[]) {
      const resolved = fs.realpathSync(expand(root, home));
      if (!fs.statSync(resolved).isDirectory())
        throw Error(`Project root must be a directory: ${resolved}`);
      if (registered.some((entry) => entry.root === resolved))
        throw Error(`Duplicate canonical project root: ${resolved}`);
      registered.push({ key, root: resolved, settings });
    }
  }
  const match = registered
    .filter((entry) => contains(entry.root, cwd))
    .sort((first, second) => second.root.length - first.root.length)[0];
  const settings = match?.settings ?? {};
  const defaults = table(config.defaults ?? {}, "defaults");
  let key: string;
  if (match) {
    key = match.key;
    if (options.projectKey && options.projectKey !== key)
      throw Error("--project-key cannot switch a matched project's policy");
  } else if (contains(source, cwd)) {
    key = projectKey(path.relative(source, cwd).split(path.sep)[0]);
    if (options.projectKey && options.projectKey !== key)
      throw Error("--project-key cannot replace the source-root project key");
  } else {
    if (options.projectKey === undefined)
      throw Error(
        "Outside source root: register this directory in trusted config or supply --project-key",
      );
    key = projectKey(options.projectKey);
    if (Object.hasOwn(projects, key))
      throw Error(
        "--project-key cannot impersonate a registered project; register this launch root",
      );
  }
  const policySource = match ? `projects.${key}` : "defaults";
  const defaultProfile = String(
    settings.profile ?? defaults.profile ?? "default",
  );
  const allowedProfiles = (settings.allowed_profiles ??
    (match ? [defaultProfile] : defaults.allowed_profiles) ?? [
      defaultProfile,
    ]) as string[];
  const profileName = options.profile ?? defaultProfile;
  if (!allowedProfiles.includes(profileName))
    throw Error(`Profile ${profileName} is not allowed for ${key}`);
  const profiles = {
    default: { packages: BASE_PACKAGES },
    ...table(config.profiles ?? {}, "profiles"),
  };
  const profile = table(
    profiles[profileName as keyof typeof profiles],
    `profiles.${profileName}`,
  );
  const allowedClients = (settings.allowed_clients ??
    defaults.allowed_clients ??
    CLIENTS) as string[];
  if (!allowedClients.includes(options.client))
    throw Error(`Client ${options.client} is not allowed for ${key}`);
  const warnings: string[] = [];
  const decisions: Record<string, string> = {
    project: match
      ? `canonical root ${match.root}`
      : contains(source, cwd)
        ? "first component below paths.source_root"
        : "--project-key",
    profile: options.profile
      ? "validated host --profile"
      : `${policySource}.profile (or built-in default)`,
    packages: `profiles.${profileName} (full list, not an overlay)`,
    launch_grant: "canonical launch directory only",
  };
  const effectiveGrants: Grant[] = [
    { path: cwd, mode: "rw", source: "launch directory" },
  ];
  function addOptional(target: string, mode: string, source: string) {
    if (mode === "off") return;
    if (!fs.existsSync(target)) {
      warnings.push(`Omitted missing optional directory: ${target}`);
      return;
    }
    if (!fs.statSync(target).isDirectory())
      throw Error(`Expected optional directory: ${target}`);
    // The baseline worktrees grant may intentionally contain the launch directory.
    if (
      source.endsWith(".worktrees") &&
      mode === "rw" &&
      contains(target, cwd)
    ) {
      const launchIndex = effectiveGrants.findIndex(
        (grant) => grant.source === "launch directory",
      );
      if (launchIndex >= 0) effectiveGrants.splice(launchIndex, 1);
    }
    effectiveGrants.push({ path: target, mode: mode as Mode, source });
  }
  for (const name of ["documents", "worktrees"] as const) {
    const modeKey = `${name}_mode`;
    const mode = String(
      settings[modeKey] ??
        paths[modeKey] ??
        (name === "documents" ? "ro" : "rw"),
    );
    const pathKey = name === "documents" ? "documents" : "worktrees_root";
    const projectSetting =
      settings[modeKey] !== undefined || settings[name] !== undefined;
    const globalSetting =
      paths[modeKey] !== undefined || paths[pathKey] !== undefined;
    const origin = projectSetting
      ? policySource
      : globalSetting
        ? "paths"
        : "built-in defaults";
    decisions[name] = `${origin}: ${mode}`;
    if (mode === "off") continue;
    let target: string;
    if (name === "documents") {
      target = configuredPath(
        settings.documents ?? paths.documents ?? "~/documents",
        home,
        settings.documents !== undefined || paths.documents !== undefined,
      );
    } else if (settings.worktrees !== undefined) {
      target = configuredPath(settings.worktrees, home, true);
    } else {
      const root = configuredPath(
        paths.worktrees_root ?? "~/worktrees",
        home,
        paths.worktrees_root !== undefined,
      );
      const expected = path.join(root, key);
      target = canonical(expected);
      if (target !== expected)
        throw Error(
          `Worktrees project directory is redirected: ${expected}; configure projects.${key}.worktrees explicitly`,
        );
    }
    addOptional(target, mode, `${origin}.${name}`);
  }
  for (const grant of (settings.extra_grants ?? []) as Table[]) {
    const resolved = fs.realpathSync(expand(grant.path, home));
    const info = fs.statSync(resolved);
    if (!info.isFile() && !info.isDirectory())
      throw Error(
        `Only regular files and directories can be granted: ${resolved}`,
      );
    effectiveGrants.push({
      path: resolved,
      mode: grant.mode as Mode,
      source: `${policySource}.extra_grants`,
    });
  }
  const protectedPaths = [
    "/nix",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/var",
    ...[
      ".config",
      ".ssh",
      ".gnupg",
      ".aws",
      ".azure",
      ".kube",
      ".docker",
      ".pi",
      ".claude",
      ".claude.json",
      ".opencode",
      ".gitconfig",
      ".git-credentials",
      ".netrc",
      ".local/share/agent-safe",
      ".local/state/agent-safe",
      ".cache/agent-safe",
      ".local/share/opencode",
    ].map((entry) => path.join(home, entry)),
  ];
  for (const grant of effectiveGrants) {
    if (grant.path === "/" || grant.path === home || grant.path === "/tmp")
      throw Error(`Refusing broad grant: ${grant.path}`);
    for (const protectedPath of protectedPaths) {
      if (
        overlaps(grant.path, protectedPath) ||
        overlaps(grant.path, canonical(protectedPath))
      ) {
        throw Error(
          `Grant ${grant.path} overlaps protected path ${protectedPath}`,
        );
      }
    }
    for (const other of effectiveGrants) {
      if (grant !== other && overlaps(grant.path, other.path))
        throw Error(
          `Ambiguous overlapping grants: ${grant.path} and ${other.path}`,
        );
    }
  }
  const globalLimits = table(config.limits ?? {}, "limits");
  const projectLimits = table(settings.limits ?? {}, "project limits");
  const linuxHard = {
    ...HARD_LIMITS,
    ...table(globalLimits.linux_hard ?? {}, "linux limits"),
    ...table(projectLimits.linux_hard ?? {}, "project Linux limits"),
  } as typeof HARD_LIMITS;
  const macosSupervised = {
    ...SUPERVISED_LIMITS,
    ...table(globalLimits.macos_supervised ?? {}, "macOS limits"),
    ...table(projectLimits.macos_supervised ?? {}, "project macOS limits"),
  } as typeof SUPERVISED_LIMITS;
  for (const [platform, values] of Object.entries({
    linux_hard: linuxHard,
    macos_supervised: macosSupervised,
  })) {
    for (const name of Object.keys(values)) {
      const local = table(projectLimits[platform] ?? {}, platform);
      const global = table(globalLimits[platform] ?? {}, platform);
      decisions[`limits.${platform}.${name}`] =
        name in local
          ? `${policySource}.limits`
          : name in global
            ? "limits"
            : "built-in defaults";
    }
  }
  const effectiveGithub: Table = {
    ...GITHUB_DEFAULTS,
    ...table(config.github ?? {}, "github"),
    ...table(settings.github ?? {}, "project github"),
  };
  const directoryGrants = (effectiveGithub.directory_grants ?? []) as Table[];
  effectiveGithub.directory_grants = directoryGrants.map((grant) => ({
    ...grant,
    root: canonical(expand(grant.root, home)),
  }));
  decisions.github =
    "built-in defaults → github → matched project github; broker enforcement required";
  decisions.route = route?.source ?? "not configured; native launch denied";
  decisions.auth_source =
    selectedRoute &&
    Object.hasOwn(table(selectedRoute, "selected client"), "auth_source")
      ? `clients.${options.client}.auth_source`
      : "built-in native_store; explain reads no authentication values";
  return {
    route,
    client: options.client,
    cwd,
    config: configPath,
    configPresent: present,
    project: key,
    matchedRoot: match?.root ?? null,
    profile: profileName,
    packages: profile.packages as string[],
    platforms: (profile.platforms ?? []) as string[],
    capabilities: (profile.capabilities ?? []) as string[],
    grants: effectiveGrants,
    limits: { linux_hard: linuxHard, macos_supervised: macosSupervised },
    github: effectiveGithub,
    ios: settings.ios ? table(settings.ios, "ios") : null,
    authentication:
      "Existing native authentication required; safe native storage/refresh integration remains a release gate. No API-key fallback and no credential reads by explain.",
    decisions,
    warnings,
  };
}
