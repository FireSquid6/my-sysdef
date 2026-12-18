import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { runWorker } from "./entry.ts";

// Separate immutable test artifact. Production never imports this TLS remapper.
await runWorker(async (config) => {
  const root = path.dirname(config.roots.home);
  if (
    !path.basename(root).startsWith("agent-safe-oc-bounded-") ||
    (await realpath(root)) !== root
  )
    throw new Error("Generated fixture root required");
  const owner = await lstat(root);
  if (
    !owner.isDirectory() ||
    owner.uid !== process.getuid!() ||
    (owner.mode & 0o777) !== 0o700
  )
    throw new Error("Private fixture root required");
  for (const value of [...Object.values(config.roots), config.database]) {
    if (!value.startsWith(root + "/") || (await realpath(value)) !== value)
      throw new Error("Fixture paths must stay in generated root");
  }
  if (
    config.guestDirectory !== null &&
    !config.guestDirectory.startsWith(root + "/")
  )
    throw new Error("Guest fixture must stay in generated root");
  const metadata = JSON.parse(
    await readFile(path.join(root, "fixture-network.json"), "utf8"),
  );
  if (
    metadata.marker !== "agent-safe-opencode-auth-fixture-v1" ||
    !Number.isSafeInteger(metadata.port) ||
    metadata.port < 1 ||
    metadata.port > 65535
  )
    throw new Error("Local TLS fixture required");
  const certificate = await readFile(path.join(root, "ca.crt"), "utf8");
  const underlying = globalThis.fetch;
  const approved = new Set([
    "https://api.anthropic.com/v1/messages",
    "https://api.anthropic.com/v1/messages?beta=true",
    "https://api.openai.com/v1/responses",
    "https://chatgpt.com/backend-api/codex/responses",
    "https://auth.openai.com/oauth/token",
    "https://auth.openai.com/api/accounts/oauth/token",
  ]);
  globalThis.fetch = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      const original = String(input);
      const options = init as RequestInit & {
        proxy?: boolean;
        tls?: { rejectUnauthorized?: boolean };
      };
      if (
        !approved.has(original) ||
        options.proxy !== false ||
        options.tls?.rejectUnauthorized !== true
      )
        throw new Error("Fixed direct fixture operation required");
      const target = new URL(original);
      const local = `https://127.0.0.1:${metadata.port}${target.pathname}${target.search}`;
      return underlying(local, {
        ...init,
        proxy: false,
        redirect: "error",
        tls: { ca: certificate, rejectUnauthorized: true },
      } as RequestInit);
    },
    {
      preconnect: () => {
        throw new Error("Fixture preconnect denied");
      },
    },
  );
});
