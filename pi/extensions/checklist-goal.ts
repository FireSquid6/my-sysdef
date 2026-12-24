import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function checklistGoal(pi: ExtensionAPI) {
  pi.registerCommand("checklist-goal", {
    description: "Run a goal as a manager with a committed checklist and step-scoped subagents",
    handler: async (args, ctx) => {
      const task = args.trim();
      if (!task) return ctx.ui.notify("Usage: /checklist-goal <objective>", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Wait for Pi to finish before starting a checklist goal.", "warning");

      const commands = pi.getCommands();
      if (!commands.some((command) => command.name === "goal-direct" && command.source === "extension")) {
        return ctx.ui.notify("/checklist-goal requires pi-goal-x's /goal-direct command.", "error");
      }
      const skill = commands.find((command) => command.name === "skill:checklist-goal" && command.source === "skill");
      if (!skill) return ctx.ui.notify("Install the checklist-goal skill and reload Pi.", "error");

      // Keep task text out of goal-direct's verification-command parser; workers own the checks.
      const taskJson = JSON.stringify(task).replaceAll("`", "\\u0060");
      pi.sendUserMessage(
        `/goal-direct Manage this task using the checklist-goal skill at ${JSON.stringify(skill.sourceInfo.path)}. Read it before taking action and follow it on every continuation. You are the manager, not an implementer or test runner. Completion requires a verified, committed, and pushed checklist. Task (JSON string): ${taskJson}`,
        { expandPromptTemplates: true },
      );
    },
  });
}
