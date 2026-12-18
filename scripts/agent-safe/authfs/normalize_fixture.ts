/** Host fixture only: run the production normalizer, with private stdin/stdout. */
import { readNativeRefreshResponse } from "../auth/native-forwarder.ts";

const input = JSON.parse(await Bun.stdin.text());
if (!["pi", "claude"].includes(input.client) || !["anthropic", "openai-codex"].includes(input.provider)) {
  throw new Error("Unsupported fixture source");
}
const normalized = await readNativeRefreshResponse(
  { client: input.client, provider: input.provider }, Response.json(input.response), input.previous,
  input.client === "claude" ? input.scopes : undefined,
);
console.log(JSON.stringify(normalized.receipt));
