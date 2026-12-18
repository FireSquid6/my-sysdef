import { prepareClaudeAuthStore } from "./prepare-pi-store.ts";

const [flag, confirmation, source, base, extra] = process.argv.slice(2);
if (flag !== "--prepare" || confirmation !== "--all-claude-stopped" || !source || !base || extra) {
  throw new Error("Usage: bun prepare-claude-store.ts --prepare --all-claude-stopped ABSOLUTE_CREDENTIALS_JSON NEW_PRIVATE_AUTH_BASE");
}
const outsideEnv = await prepareClaudeAuthStore({ source, base, allClaudeStopped: true });
console.log(JSON.stringify({ prepared: true, outsideEnv,
  prerequisite: "Every outside Claude launch must use this environment override; original host config remains unchanged." }));
