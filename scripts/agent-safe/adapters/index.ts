import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { anthropicKeyPlaceholder } from "../auth/transport.ts";
import {
  supportedMethods,
  type SupportedMethod,
} from "../opencode-auth/protocol";

export const versions = {
  pi: "1.10.0",
  claude: "2.1.232",
  opencode: "2.2.5",
} as const;
export type Client = keyof typeof versions;
export const instructions = `You are running in agent-safe. Granted workspace writes persist. To request access, run request_access --help in the normal shell and use its request-only interface. Requests do not grant access; only the separate host approval interface can approve them. Do not use MCP for access requests.`;

// Supplied by trusted packaging/auth code, never by workspace config or client output.
export interface AdapterInput {
  client: Client;
  binary: string;
  cwd: string;
  root: string;
  path: string;
  provider: "anthropic" | "openai-codex" | "openai";
  /** Frozen host-native selection, never a workspace configuration choice. */
  authMethod?: SupportedMethod;
  model: string;
}
export interface Association extends AdapterInput {
  schema: 1;
  wrapperID: string;
  nativeID: string;
  nativeConversationID: string;
  version: string;
  configDigest: string;
}
export interface AdapterPlan {
  command: string[];
  env: Record<string, string>;
  cwd: string;
  readonlyFiles: { path: string; content: string }[];
  readonlyDirectories: string[];
  writableDirectories: string[];
  auth: { client: Client; directory: string };
  blockers: string[];
}
function absolute(value: string): string {
  if (
    !path.isAbsolute(value) ||
    path.normalize(value) !== value ||
    /[\0\r\n]/.test(value)
  ) {
    throw new Error("Adapter paths must be normalized absolute paths");
  }
  return value;
}
export function versionGate(client: Client, output: string): void {
  const accepted =
    client === "claude"
      ? `${versions[client]} (Claude Code)`
      : client === "opencode"
        ? `opencode v${versions[client]}`
        : versions[client];
  if (output.trim() !== accepted)
    throw new Error(`Unsupported ${client} version`);
}
function configuration(input: AdapterInput): AdapterPlan["readonlyFiles"] {
  const config = path.join(input.root, "config");
  if (input.client === "pi")
    return [
      {
        path: path.join(config, "pi/settings.json"),
        content: JSON.stringify({
          packages: [],
          extensions: [],
          skills: [],
          prompts: [],
          themes: [],
          enableMcp: false,
          transport: "sse",
        }),
      },
      {
        path: path.join(config, "pi/models.json"),
        content: '{"providers":{}}',
      },
      { path: path.join(config, "pi/SYSTEM.md"), content: instructions },
      { path: path.join(config, "pi/APPEND_SYSTEM.md"), content: "" },
    ];
  if (input.client === "claude")
    return [
      { path: path.join(config, "claude/settings.json"), content: "{}" },
      {
        path: path.join(config, "claude/mcp.json"),
        content: '{"mcpServers":{}}',
      },
    ];
  return [
    {
      path: path.join(config, "xdg/opencode/AGENTS.md"),
      content: instructions,
    },
    {
      path: path.join(config, "xdg/opencode/opencode.json"),
      content: JSON.stringify({
        update: "disable",
        share: "disabled",
        warming: false,
        snapshots: false,
        lsp: false,
        formatter: false,
        mcp: {},
        commands: {},
        skills: [],
        instructions: [],
        plugins: [],
        model: { providerID: input.provider, model: input.model },
        providers: {
          [input.provider]: {
            package:
              input.provider === "openai"
                ? "@opencode/ai/providers/openai"
                : input.authMethod === "key"
                  ? "@opencode/ai/providers/anthropic"
                  : "@ai-sdk/anthropic",
            ...(input.provider === "openai"
              ? {
                  settings: {
                    transport: "http",
                    encoding: input.authMethod === "key" ? "none" : "zstd",
                  },
                }
              : {}),
            models: {
              [input.model]: {
                name: input.model,
                capabilities: {
                  tools: true,
                  input: ["text"],
                  output: ["text"],
                },
                limit: { context: 200000, output: 4096 },
              },
            },
          },
        },
      }),
    },
  ];
}
function digest(input: AdapterInput): string {
  const {
    client,
    binary,
    cwd,
    root,
    path: searchPath,
    provider,
    authMethod,
    model,
  } = input;
  return createHash("sha256")
    .update(
      JSON.stringify({
        client,
        binary,
        cwd,
        root,
        searchPath,
        provider,
        authMethod,
        model,
        version: versions[client],
        files: configuration(input),
      }),
    )
    .digest("hex");
}
export function createAssociation(input: AdapterInput): Association {
  if (process.platform !== "linux") throw new Error("Linux adapters only");
  if (!Object.hasOwn(versions, input.client))
    throw new Error("Unsupported client");
  for (const value of [input.root, input.cwd, input.binary]) absolute(value);
  if (
    !(
      (input.provider === "anthropic" &&
        (input.authMethod === undefined ||
          (input.client === "opencode" && input.authMethod === "key"))) ||
      (input.client === "pi" &&
        input.provider === "openai-codex" &&
        input.authMethod === undefined) ||
      (input.client === "opencode" &&
        input.provider === "openai" &&
        input.authMethod !== undefined &&
        supportedMethods.includes(input.authMethod))
    ) ||
    typeof input.model !== "string" ||
    !/^[a-zA-Z0-9._-]+$/.test(input.model)
  )
    throw new Error("Unsupported provider/model");
  const wrapperID = randomUUID();
  const nativeID =
    input.client === "pi"
      ? path.join(input.root, "state/pi", `${wrapperID}.jsonl`)
      : input.client === "claude"
        ? randomUUID()
        : `ses_${randomUUID().replaceAll("-", "")}`;
  return {
    ...input,
    schema: 1,
    wrapperID,
    nativeID,
    nativeConversationID: input.client === "pi" ? wrapperID : nativeID,
    version: versions[input.client],
    configDigest: digest(input),
  };
}
export function saveAssociation(
  filename: string,
  association: Association,
): void {
  fs.writeFileSync(filename, JSON.stringify(association), {
    flag: "wx",
    mode: 0o600,
  });
}
function validateAssociation(saved: Association): Association {
  const expected = createAssociation(saved);
  if (
    saved.schema !== 1 ||
    saved.version !== expected.version ||
    saved.configDigest !== expected.configDigest ||
    !/^[a-f0-9-]{36}$/.test(saved.wrapperID) ||
    saved.nativeConversationID !==
      (saved.client === "pi" ? saved.wrapperID : saved.nativeID) ||
    (saved.client === "pi"
      ? saved.nativeID !==
        path.join(saved.root, "state/pi", `${saved.wrapperID}.jsonl`)
      : saved.client === "claude"
        ? !/^[a-f0-9-]{36}$/.test(saved.nativeID)
        : !/^ses_[a-f0-9]{32}$/.test(saved.nativeID))
  ) {
    throw new Error("Invalid persisted adapter association");
  }
  return saved;
}
export function loadAssociation(filename: string): Association {
  return validateAssociation(JSON.parse(fs.readFileSync(filename, "utf8")));
}
export const metadataByteLimit = 64 * 1024;

function readSessionMetadata(
  filename: string,
  accepts: (record: Record<string, unknown>) => boolean,
): Record<string, unknown> {
  const descriptor = fs.openSync(
    filename,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    if (!fs.fstatSync(descriptor).isFile())
      throw new Error("Session metadata requires a regular file");
    const buffer = Buffer.alloc(metadataByteLimit + 1);
    let length = 0,
      parsedUntil = 0;
    const parse = (end: number) => {
      let record: unknown;
      try {
        record = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            buffer.subarray(parsedUntil, end),
          ),
        );
      } catch {
        throw new Error("Invalid session metadata JSON/UTF-8");
      }
      parsedUntil = end + 1;
      if (!record || typeof record !== "object" || Array.isArray(record))
        throw new Error("Invalid session metadata record");
      return record as Record<string, unknown>;
    };
    while (length <= metadataByteLimit) {
      const count = fs.readSync(
        descriptor,
        buffer,
        length,
        Math.min(4096, buffer.length - length),
        null,
      );
      if (count === 0) {
        if (length > parsedUntil) {
          const record = parse(length);
          if (accepts(record)) return record;
        }
        throw new Error("Session identity metadata missing");
      }
      length += count;
      if (length > metadataByteLimit)
        throw new Error("Session metadata exceeds 65536-byte limit");
      let newline = buffer.indexOf(10, parsedUntil);
      while (newline >= 0 && newline < length) {
        const record = parse(newline);
        if (accepts(record)) return record;
        newline = buffer.indexOf(10, parsedUntil);
      }
    }
    throw new Error("Session metadata exceeds 65536-byte limit");
  } finally {
    fs.closeSync(descriptor);
  }
}

// Pi 1.10.0 accepts this v3 header through --session; exclusive creation never replaces a transcript.
export function initializePiSession(
  association: Association,
  stateDirectory = path.join(association.root, "state"),
): void {
  validateAssociation(association);
  if (association.client !== "pi")
    throw new Error("Pi initialization requires a Pi association");
  const filename = path.join(
    stateDirectory,
    "pi",
    `${association.wrapperID}.jsonl`,
  );
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    filename,
    JSON.stringify({
      type: "session",
      version: 3,
      id: association.nativeConversationID,
      timestamp: new Date().toISOString(),
      cwd: association.cwd,
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}

// Seed only private onboarding/bookkeeping; native settings and host approvals stay separate.
export function initializeClaudeSession(
  association: Association,
  stateDirectory = path.join(association.root, "state"),
): void {
  validateAssociation(association);
  if (association.client !== "claude")
    throw new Error("Claude initialization requires a Claude association");
  const filename = path.join(stateDirectory, "claude/.claude.json");
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    filename,
    JSON.stringify({
      hasCompletedOnboarding: true,
      autoUpdates: false,
      bypassPermissionsModeAccepted: false,
      customApiKeyResponses: {
        approved: [anthropicKeyPlaceholder.trim().slice(-20)],
      },
    }),
    { flag: "wx", mode: 0o600 },
  );
}

export function verifySession(
  association: Association,
  stateDirectory = path.join(association.root, "state"),
): void {
  if (association.client === "pi") {
    const filename = path.join(
      stateDirectory,
      "pi",
      `${association.wrapperID}.jsonl`,
    );
    const header = readSessionMetadata(filename, () => true);
    if (
      header.type !== "session" ||
      header.version !== 3 ||
      header.id !== association.nativeConversationID ||
      header.cwd !== association.cwd
    )
      throw new Error("Pi session identity mismatch");
    return;
  }
  if (association.client === "claude") {
    const project = association.cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const filename = path.join(
      stateDirectory,
      "claude/projects",
      project,
      `${association.nativeID}.jsonl`,
    );
    const record = readSessionMetadata(
      filename,
      (record) => record.sessionId !== undefined && record.cwd !== undefined,
    );
    if (
      record.sessionId !== association.nativeConversationID ||
      record.cwd !== association.cwd
    ) {
      throw new Error("Claude session identity mismatch");
    }
    return;
  }
  const database = new Database(
    path.join(stateDirectory, "data/opencode/opencode.db"),
    { readonly: true },
  );
  try {
    const row = database
      .query("SELECT directory FROM session_v2 WHERE id = ?")
      .get(association.nativeID) as { directory: string } | null;
    if (!row || row.directory !== association.cwd)
      throw new Error("OpenCode session does not exist in private DB");
  } finally {
    database.close();
  }
}
export function planAdapter(
  association: Association,
  resume: boolean,
  prompt?: string,
  stateDirectory?: string,
): AdapterPlan {
  const input = validateAssociation(association);
  const config = path.join(input.root, "config"),
    state = path.join(input.root, "state");
  if (resume) verifySession(input, stateDirectory);
  const env: Record<string, string> = {
    HOME: path.join(config, "home"),
    PATH: input.path,
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    XDG_CONFIG_HOME: path.join(config, "xdg"),
    XDG_DATA_HOME: path.join(state, "data"),
    XDG_STATE_HOME: path.join(state, "xdg"),
    XDG_CACHE_HOME: path.join(state, "cache"),
  };
  let args: string[];
  if (input.client === "pi") {
    env.PI_CODING_AGENT_DIR = path.join(config, "pi");
    env.PI_OFFLINE = "1";
    args = [
      "--agent-dir",
      env.PI_CODING_AGENT_DIR,
      "--offline",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
      "--system-prompt",
      instructions,
      "--provider",
      input.provider,
      "--model",
      input.model,
      "--session",
      input.nativeID,
      "--session-dir",
      path.join(state, "pi"),
    ];
    if (prompt !== undefined)
      args.push("--print", "--mode", "json", "--", prompt);
  } else if (input.client === "claude") {
    env.CLAUDE_CONFIG_DIR = path.join(state, "claude");
    env.DISABLE_AUTOUPDATER = "1";
    env.DISABLE_INSTALLATION_CHECKS = "1";
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    args = [
      "--safe-mode",
      "--setting-sources",
      "",
      "--settings",
      path.join(config, "claude/settings.json"),
      "--strict-mcp-config",
      "--mcp-config",
      path.join(config, "claude/mcp.json"),
      "--disable-slash-commands",
      "--no-chrome",
      "--system-prompt",
      instructions,
      "--model",
      input.model,
      resume ? "--resume" : "--session-id",
      input.nativeID,
    ];
    if (prompt !== undefined)
      args.push(
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--",
        prompt,
      );
  } else {
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    env.OPENCODE_DISABLE_CLAUDE_CODE = "1";
    env.OPENCODE_DISABLE_MODELS_FETCH = "1";
    env.OPENCODE_DISABLE_FILEWATCHER = "1";
    env.OPENCODE_DISABLE_FFF = "1";
    env.OPENCODE_CONFIG = path.join(config, "xdg/opencode/opencode.json");
    args =
      prompt === undefined
        ? ["--standalone", "--session", input.nativeID]
        : [
            "run",
            "--standalone",
            "--session",
            input.nativeID,
            "--model",
            `${input.provider}/${input.model}`,
            "--format",
            "json",
            "--",
            prompt,
          ];
  }
  return {
    command: [input.binary, ...args],
    env,
    cwd: input.cwd,
    readonlyFiles: configuration(input),
    readonlyDirectories: [config],
    writableDirectories: [state],
    auth: {
      client: input.client,
      directory:
        input.client === "pi"
          ? path.join(config, "pi")
          : input.client === "opencode"
            ? path.join(state, "data/opencode")
            : path.join(state, input.client),
    },
    blockers: [
      "Adapter-only plan: namespace, immutable mounts, resources and auth transport must be enforced by parent.",
      ...(input.client === "claude"
        ? [
            "Safe mode retains managed policy; backend must exclude host managed configuration.",
          ]
        : []),
    ],
  };
}
