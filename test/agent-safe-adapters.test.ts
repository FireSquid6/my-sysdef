import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  createAssociation,
  initializePiSession,
  initializeClaudeSession,
  instructions,
  metadataByteLimit,
  loadAssociation,
  planAdapter,
  saveAssociation,
  verifySession,
  versionGate,
  versions,
  type Client,
} from "../scripts/agent-safe/adapters";
import { runMockHarness } from "../scripts/agent-safe/adapters/mock-harness";
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-unit-"));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});
function association(client: Client) {
  return createAssociation({
    client,
    root,
    cwd: root,
    binary: `/nix/store/fixture/bin/${client}`,
    path: "/fixture/bin",
    provider: "anthropic",
    model: "claude-sonnet-4-20250514",
  });
}
for (const client of Object.keys(versions) as Client[]) {
  test(`${client}: exact version gate rejects approximate/new releases`, () => {
    const output =
      client === "claude"
        ? `${versions[client]} (Claude Code)`
        : client === "opencode"
          ? `opencode v${versions[client]}`
          : versions[client];
    versionGate(client, output + "\n");
    for (const bad of [
      "latest",
      output + "-dev",
      "prefix " + output,
      output + "\n1.0.0",
    ])
      expect(() => versionGate(client, bad)).toThrow();
  });
  test(`${client}: persisted association is exact, private and immutable-by-contract`, () => {
    const target = association(client),
      decoy = association(client);
    expect(target.nativeID).not.toBe(decoy.nativeID);
    const filename = path.join(root, "association.json");
    saveAssociation(filename, target);
    expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
    expect(() => saveAssociation(filename, decoy)).toThrow();
    expect(loadAssociation(filename)).toEqual(target);
    const plan = planAdapter(target, false);
    expect(plan.command).not.toContain("--continue");
    expect(plan.command).not.toContain("--bare");
    expect(plan.command).toContain(target.nativeID);
    expect(plan.env.HOME).toBe(path.join(root, "config/home"));
    expect(plan.env.PATH).toBe("/fixture/bin");
    expect(plan.env.NODE_OPTIONS).toBeUndefined();
    expect(
      plan.readonlyFiles.some((file) =>
        file.content.includes("request_access"),
      ) || plan.command.includes(instructions),
    ).toBe(true);
    expect(plan.writableDirectories).toEqual([path.join(root, "state")]);
    expect(plan.blockers.length).toBeGreaterThan(0);
    expect(() => planAdapter(target, true)).toThrow();
    expect(() =>
      planAdapter({ ...target, configDigest: "changed" }, false),
    ).toThrow();
    fs.writeFileSync(
      filename,
      JSON.stringify({ ...target, nativeID: "latest" }),
    );
    expect(() => loadAssociation(filename)).toThrow();
  });
}
test("OpenCode native OpenAI methods use frozen official provider configuration", () => {
  for (const authMethod of [
    "chatgpt-browser",
    "chatgpt-headless",
    "chatgpt-token-sharing",
    "key",
  ] as const) {
    const saved = createAssociation({
      ...association("opencode"),
      provider: "openai",
      authMethod,
      model: "gpt-6.1-sol",
    });
    const plan = planAdapter(saved, false);
    const file = plan.readonlyFiles.find((file) =>
      file.path.endsWith("opencode.json"),
    )!;
    const config = JSON.parse(file.content);
    expect(config.providers.openai.package).toBe(
      "@opencode/ai/providers/openai",
    );
    expect(config.providers.openai.settings).toEqual({
      transport: "http",
      encoding: authMethod === "key" ? "none" : "zstd",
    });
    expect(() =>
      planAdapter(
        {
          ...saved,
          authMethod: authMethod === "key" ? "chatgpt-browser" : "key",
        },
        false,
      ),
    ).toThrow();
  }
  expect(() =>
    createAssociation({ ...association("opencode"), provider: "openai" }),
  ).toThrow();
  expect(() =>
    createAssociation({
      ...association("pi"),
      provider: "openai",
      authMethod: "key",
    }),
  ).toThrow();
  expect(() =>
    createAssociation({ ...association("claude"), authMethod: "key" }),
  ).toThrow();
});

test("Pi uses one absolute transcript and ignores project discovery", () => {
  const saved = association("pi");
  const plan = planAdapter(saved, false);
  const settings = plan.readonlyFiles.find(file => file.path.endsWith("settings.json"))!;
  const models = plan.readonlyFiles.find(file => file.path.endsWith("models.json"))!;
  expect(JSON.parse(settings.content).transport).toBe("sse");
  expect(JSON.parse(models.content)).toEqual({ providers: {} });
  expect(path.isAbsolute(saved.nativeID)).toBe(true);
  for (const flag of [
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-approve",
    "--offline",
  ])
    expect(plan.command).toContain(flag);
  initializePiSession(saved);
  expect(planAdapter(saved, true).command).toContain(saved.nativeID);
});
test("Pi preserves launcher-owned conversation ID and rejects same-cwd decoy substitution", () => {
  const target = association("pi"),
    decoy = association("pi");
  initializePiSession(target);
  initializePiSession(decoy);
  const original = fs.readFileSync(target.nativeID, "utf8");
  expect(JSON.parse(original).id).toBe(target.nativeConversationID);
  expect(() => initializePiSession(target)).toThrow();
  expect(fs.readFileSync(target.nativeID, "utf8")).toBe(original);
  fs.copyFileSync(decoy.nativeID, target.nativeID);
  expect(() => verifySession(target)).toThrow("Pi session identity mismatch");
  expect(() => planAdapter(target, true)).toThrow(
    "Pi session identity mismatch",
  );
});
test("Claude seeds only private mutable onboarding and public-placeholder trust once", () => {
  const saved = association("claude");
  initializeClaudeSession(saved);
  const filename = path.join(planAdapter(saved, false).env.CLAUDE_CONFIG_DIR!, ".claude.json");
  const original = fs.readFileSync(filename, "utf8");
  expect(JSON.parse(original)).toEqual({
    hasCompletedOnboarding: true,
    autoUpdates: false,
    bypassPermissionsModeAccepted: false,
    customApiKeyResponses: { approved: ["unusable-placeholder"] },
  });
  expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(filename)).mode & 0o777).toBe(0o700);
  expect(() => initializeClaudeSession(saved)).toThrow();
  expect(fs.readFileSync(filename, "utf8")).toBe(original);
  expect(() => initializeClaudeSession(association("pi"))).toThrow("Claude association");
});
test("Claude scans only bounded metadata and rejects oversized, missing, or invalid records", () => {
  const saved = association("claude");
  const project = saved.cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const filename = path.join(
    root,
    "state/claude/projects",
    project,
    `${saved.nativeID}.jsonl`,
  );
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const metadata =
    JSON.stringify({ sessionId: saved.nativeConversationID, cwd: saved.cwd }) +
    "\n";
  fs.writeFileSync(filename, "{}\n" + metadata);
  fs.truncateSync(filename, 8 * 1024 * 1024);
  expect(() => verifySession(saved)).not.toThrow();
  for (const [content, error] of [
    [
      " ".repeat(metadataByteLimit + 1) + "\n" + metadata,
      "Session metadata exceeds 65536-byte limit",
    ],
    ["not-json\n" + metadata, "Invalid session metadata JSON/UTF-8"],
    ["null\n", "Invalid session metadata record"],
    ["{}\n", "Session identity metadata missing"],
    [
      JSON.stringify({
        sessionId: association("claude").nativeID,
        cwd: saved.cwd,
      }) + "\n",
      "Claude session identity mismatch",
    ],
  ]) {
    fs.writeFileSync(filename, content!);
    expect(() => verifySession(saved)).toThrow(error!);
  }
});
test("OpenCode verifies an existing private DB session before the create-capable flag", () => {
  const saved = association("opencode");
  const databaseFile = path.join(root, "state/data/opencode/opencode.db");
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
  const database = new Database(databaseFile);
  database.exec("CREATE TABLE session_v2(id TEXT PRIMARY KEY, directory TEXT)");
  database
    .query("INSERT INTO session_v2 VALUES (?, ?)")
    .run(saved.nativeID, root + "/wrong");
  expect(() => planAdapter(saved, true)).toThrow("does not exist");
  database
    .query("UPDATE session_v2 SET directory = ? WHERE id = ?")
    .run(root, saved.nativeID);
  database.close();
  expect(planAdapter(saved, true).command).toContain("--standalone");
});
test("untrusted paths and provider/model selectors fail closed", () => {
  const valid = association("pi");
  for (const binary of ["pi", "/bin/../bin/pi", "/bin/pi\n"])
    expect(() => createAssociation({ ...valid, binary })).toThrow();
  expect(() => createAssociation({ ...valid, model: "!execute" })).toThrow();
  for (const model of [null, 123, true])
    expect(() => createAssociation(JSON.parse(JSON.stringify({ ...valid, model })))).toThrow();
});
// Explicit opt-in paths are packaging outputs, not a search of host installations.
for (const client of Object.keys(versions) as Client[]) {
  const binary = process.env[`AGENT_SAFE_TEST_${client.toUpperCase()}_BINARY`];
  (binary ? test : test.skip)(
    `${client}: pinned real binary mock tools/sentinels/exact resume (adapter-only)`,
    async () => {
      const receipt = await runMockHarness(client, binary!);
      expect(receipt.tools).toHaveLength(3);
      expect(receipt.resumed).toBe(true);
      expect(receipt.namespace).toBe(false);
    },
    180_000,
  );
}
