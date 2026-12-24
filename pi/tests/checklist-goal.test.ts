import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import checklistGoal from "../extensions/checklist-goal";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
const commands = [
  { name: "goal-direct", source: "extension" },
  { name: "skill:checklist-goal", source: "skill", sourceInfo: { path: "/pi skills/checklist-goal/SKILL.md" } },
];

function harness(available = commands) {
  let handler!: CommandHandler;
  const sent: Parameters<ExtensionAPI["sendUserMessage"]>[] = [];
  const notices: string[] = [];
  checklistGoal({
    registerCommand: (name: string, command: { handler: CommandHandler }) => {
      expect(name).toBe("checklist-goal");
      handler = command.handler;
    },
    getCommands: () => available,
    sendUserMessage: (...message: Parameters<ExtensionAPI["sendUserMessage"]>) => sent.push(message),
  } as unknown as ExtensionAPI);
  return {
    sent,
    notices,
    run: (args: string, idle = true) => handler(args, {
      isIdle: () => idle,
      ui: { notify: (text: string) => notices.push(text) },
    } as Parameters<CommandHandler>[1]),
  };
}

test("dispatches a real goal command with the manager skill and task", async () => {
  const h = harness();
  const objective = "Add receipts\nVerify command: `bun test`";
  await h.run(objective);
  expect(h.notices).toEqual([]);
  expect(h.sent).toHaveLength(1);
  const [message, options] = h.sent[0];
  const brief = String(message);
  expect(brief).toStartWith('/goal-direct Manage this task using the checklist-goal skill at "/pi skills/checklist-goal/SKILL.md"');
  expect(brief).not.toContain("`");
  expect(JSON.parse(brief.split("Task (JSON string): ")[1])).toBe(objective);
  expect(options).toEqual({ expandPromptTemplates: true });
});

test("does not start without an objective, an idle session, and both resources", async () => {
  for (const [args, idle, available, message] of [
    [" ", true, commands, "Usage:"],
    ["Task", false, commands, "Wait for Pi"],
    ["Task", true, [], "requires pi-goal-x"],
    ["Task", true, commands.slice(0, 1), "Install the checklist-goal skill"],
  ] as const) {
    const h = harness([...available]);
    await h.run(args, idle);
    expect(h.sent).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toContain(message);
  }
});
