import fs from "node:fs";
import { request as httpRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { terminalSafe } from "./display";

export const HELP = `request_access --path PATH --access read|write --reason REASON [--recursive] [--duration once|session]
request_access status ID | take ID
Read defaults to one UTF-8 regular-file read <=1 MiB. Write/recursive requests default to session duration.
Session grants are pending restart, not immediately usable. Directories require --recursive.
Host approval is always separate; this helper cannot approve. Final statuses: denied, unavailable, expired,
approved-one-time-read, approved-session-grant-pending-restart. No configured request relay means unavailable.`;

function messageFor(argv: string[], session: string): object {
  const [operation, ...args] = argv[0]?.startsWith("--")
    ? ["request", ...argv]
    : argv;
  if (operation === "request") {
    const values: Record<string, string | boolean> = {};
    for (let index = 0; index < args.length; index++) {
      const key = args[index];
      if (
        ![
          "--path",
          "--reason",
          "--access",
          "--mode",
          "--duration",
          "--recursive",
        ].includes(key) ||
        key in values
      )
        throw Error("Invalid request arguments");
      if (
        key !== "--recursive" &&
        (!args[index + 1] || args[index + 1].startsWith("--"))
      )
        throw Error("Missing request argument");
      values[key] = key === "--recursive" ? true : args[++index];
    }
    if (
      typeof values["--path"] !== "string" ||
      typeof values["--reason"] !== "string"
    )
      throw Error("Path and reason required");
    const access = values["--access"];
    if (access !== undefined && access !== "read" && access !== "write")
      throw Error("Invalid access");
    const mode =
      access === "write"
        ? "rw"
        : access === "read"
          ? "ro"
          : (values["--mode"] ?? "ro");
    if (values["--mode"] !== undefined && values["--mode"] !== mode)
      throw Error("Conflicting access");
    return {
      op: "request",
      session,
      request: {
        session,
        nonce: randomUUID(),
        path: values["--path"],
        reason: values["--reason"],
        mode,
        duration:
          values["--duration"] ??
          (mode === "rw" || values["--recursive"] ? "session" : "once"),
        recursive: values["--recursive"] === true,
      },
    };
  }
  if (["status", "take"].includes(operation) && args.length === 1)
    return { op: operation, session, id: args[0] };
  throw Error("Only request, status and take are supported");
}

function exchangePipes(
  payload: Buffer,
  environment: NodeJS.ProcessEnv,
): object {
  const readFd = Number(environment.AGENT_SAFE_RESPONSE_FD);
  const writeFd = Number(environment.AGENT_SAFE_REQUEST_FD);
  if (
    ![readFd, writeFd].every(
      (descriptor) => Number.isSafeInteger(descriptor) && descriptor >= 3,
    ) ||
    readFd === writeFd
  )
    throw Error("Request channel unavailable");
  let written = 0;
  while (written < payload.length) {
    const count = fs.writeSync(writeFd, payload, written);
    if (!count) throw Error("Request channel failed");
    written += count;
  }
  const chunks: Buffer[] = [];
  let length = 0;
  while (length <= 7 * 1048576) {
    const chunk = Buffer.alloc(4096);
    const count = fs.readSync(readFd, chunk);
    if (!count) throw Error("Request channel closed");
    const data = chunk.subarray(0, count);
    chunks.push(data);
    length += count;
    if (data.includes(10))
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
  throw Error("Response too large");
}

export async function requestAccess(
  argv: string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<object> {
  const session = environment.AGENT_SAFE_SESSION;
  if (!session) throw Error("Request channel unavailable");
  const payload = Buffer.from(JSON.stringify(messageFor(argv, session)) + "\n");
  if (payload.length > 16384) throw Error("Request too large");
  if (!environment.AGENT_SAFE_ACCESS_URL)
    return exchangePipes(payload, environment);
  const url = new URL(environment.AGENT_SAFE_ACCESS_URL);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== "/request-access" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw Error("Invalid private request relay");
  return await new Promise<object>((resolve, reject) => {
    const outgoing = httpRequest(
      url,
      {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "content-length": String(payload.length),
        },
      },
      (incoming) => {
        if (incoming.statusCode !== 200) {
          incoming.destroy();
          reject(Error("Request relay unavailable"));
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        incoming.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > 7 * 1048576)
            incoming.destroy(Error("Response too large"));
          else chunks.push(chunk);
        });
        incoming.on("error", reject);
        incoming.on("end", () => {
          try {
            resolve(
              JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                ),
              ),
            );
          } catch {
            reject(Error("Invalid request response"));
          }
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}

if (import.meta.main) {
  const proxyNames = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ];
  if (
    process.env.AGENT_SAFE_ACCESS_URL &&
    proxyNames.some((name) => process.env[name])
  ) {
    // Bun caches proxy settings before main; only a clean helper process reliably bypasses them.
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      NO_PROXY: "127.0.0.1",
      no_proxy: "127.0.0.1",
    };
    for (const name of proxyNames) delete environment[name];
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        ...process.argv.slice(1),
      ],
      {
        env: environment,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    process.exit(await child.exited);
  }
  if (
    process.argv.slice(2).length === 1 &&
    ["--help", "-h"].includes(process.argv[2])
  )
    console.log(HELP);
  else {
    try {
      console.log(
        terminalSafe(
          JSON.stringify(await requestAccess(process.argv.slice(2))),
        ),
      );
    } catch {
      console.log('{"status":"unavailable"}');
      process.exitCode = 1;
    }
  }
}
