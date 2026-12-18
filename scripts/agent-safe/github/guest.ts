// Guest-only request client: imports no host broker, credential helper or transport.
import { parseGh } from "./parser";
import { readBoundedBody } from "./streams";
export async function requestGh(
  argv: string[],
  options: { port: number; session: string; fetch?: typeof fetch },
): Promise<{ stdout: string; exitCode: number }> {
  parseGh(argv);
  if (
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65535 ||
    !options.session ||
    options.session.length > 256
  )
    throw Error("Missing scoped GitHub request channel");
  const response = await (options.fetch ?? fetch)(
    `http://127.0.0.1:${options.port}/github`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: options.session, kind: "gh", argv }),
      redirect: "error",
      signal: AbortSignal.timeout(120000),
    },
  );
  const bytes = await readBoundedBody(response.body, 5 * 1024 * 1024);
  if (response.status !== 200)
    throw Error("Scoped GitHub operation denied or unavailable");
  const result = JSON.parse(bytes.toString("utf8"));
  if (
    !result ||
    typeof result.stdout !== "string" ||
    !Number.isInteger(result.exitCode) ||
    result.exitCode < 0 ||
    result.exitCode > 255
  )
    throw Error("Invalid GitHub response");
  return { stdout: result.stdout, exitCode: result.exitCode };
}
if (import.meta.main) {
  try {
    if (
      ["GH_REPO", "GH_HOST", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN"].some(
        (name) => process.env[name] !== undefined,
      )
    )
      throw Error("GitHub environment overrides unsupported");
    const result = await requestGh(process.argv.slice(2), {
      port: Number(process.env.AGENT_SAFE_REQUEST_PORT),
      session: process.env.AGENT_SAFE_SESSION ?? "",
    });
    process.stdout.write(result.stdout);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
