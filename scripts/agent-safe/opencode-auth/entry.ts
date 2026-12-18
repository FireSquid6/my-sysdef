import { createReadStream, closeSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { servePipeOperations } from "../auth/pipe-transport.ts";
import {
  createAuthWorker,
  inspectSelectedAuth,
  prepareGuestAuth,
} from "./worker.ts";
import {
  selectedOperation,
  allowedOperations,
  supportedMethods,
  type WorkerConfiguration,
  type AuthOperation,
} from "./protocol.ts";

const rootKeys = [
  "home",
  "data",
  "cache",
  "config",
  "state",
  "tmp",
  "bin",
  "log",
  "repos",
];
async function configuration(): Promise<WorkerConfiguration> {
  const input = createReadStream("/dev/null", { fd: 3, highWaterMark: 4096 });
  const timer = setTimeout(
    () => input.destroy(new Error("Host configuration expired")),
    15_000,
  );
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > 64 * 1024) throw new Error("Host configuration limit");
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(",") !==
        "database,expectedCredentialID,expectedMethod,guestDirectory,models,preparedNativeIdentity,provider,roots,scopeToken,sessionID" ||
      value.preparedNativeIdentity !== true ||
      (value.guestDirectory !== null &&
        (typeof value.guestDirectory !== "string" ||
          !isAbsolute(value.guestDirectory))) ||
      (value.expectedCredentialID === null
        ? value.expectedMethod !== null
        : typeof value.expectedCredentialID !== "string" ||
          !/^[a-zA-Z0-9_-]{1,128}$/.test(value.expectedCredentialID) ||
          !supportedMethods.includes(value.expectedMethod)) ||
      !["openai", "anthropic"].includes(value.provider) ||
      typeof value.database !== "string" ||
      !isAbsolute(value.database) ||
      typeof value.sessionID !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(value.sessionID) ||
      typeof value.scopeToken !== "string" ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(value.scopeToken) ||
      !Array.isArray(value.models) ||
      value.models.length === 0 ||
      value.models.length > 64 ||
      value.models.some(
        (model: unknown) =>
          typeof model !== "string" || model.length === 0 || model.length > 128,
      ) ||
      !value.roots ||
      typeof value.roots !== "object" ||
      Array.isArray(value.roots) ||
      Object.keys(value.roots).sort().join(",") !==
        [...rootKeys].sort().join(",") ||
      rootKeys.some(
        (key) =>
          typeof value.roots[key] !== "string" || !isAbsolute(value.roots[key]),
      )
    ) {
      throw new Error("Unsupported trusted host configuration");
    }
    return value as WorkerConfiguration;
  } finally {
    clearTimeout(timer);
    input.destroy();
  }
}

// setup is an immutable fixture callback, never an IPC/config option.
export async function runWorker(
  setup?: (config: WorkerConfiguration) => Promise<void>,
): Promise<void> {
  let worker: Awaited<ReturnType<typeof createAuthWorker>> | undefined;
  let operations: ReturnType<typeof servePipeOperations> | undefined;
  try {
    if (Bun.argv.length !== 2) throw new Error("No worker arguments supported");
    const fixed = await configuration();
    await setup?.(fixed);
    const selected = await inspectSelectedAuth(fixed);
    if (
      fixed.expectedCredentialID !== null &&
      (fixed.expectedCredentialID !== selected.credentialID ||
        fixed.expectedMethod !== selected.method)
    ) {
      throw new Error("Native account binding changed");
    }
    worker = await createAuthWorker({ ...fixed, ...selected });
    if (fixed.guestDirectory !== null)
      await prepareGuestAuth({
        directory: fixed.guestDirectory,
        provider: fixed.provider,
        method: selected.method,
        scopeToken: fixed.scopeToken,
      });
    const operation = selectedOperation({ ...fixed, ...selected });
    const policyOperations = allowedOperations({ ...fixed, ...selected });
    const close = () => operations?.close();
    process.once("SIGTERM", close);
    process.once("SIGINT", close);
    operations = servePipeOperations(
      {
        input: process.stdin,
        write: (bytes) =>
          new Promise<void>((resolve, reject) => {
            process.stdout.write(bytes, (error) =>
              error
                ? reject(new Error("Worker response pipe failed"))
                : resolve(),
            );
          }),
      },
      { operations: policyOperations, models: fixed.models, maxConcurrent: 1 },
      (request) => {
        const anthropic = fixed.provider === "anthropic";
        const presented =
          request.headers[anthropic ? "x-api-key" : "authorization"];
        const expected = anthropic
          ? fixed.scopeToken
          : `Bearer ${fixed.scopeToken}`;
        if (presented !== expected)
          return Promise.reject(new Error("Invalid scoped transport binding"));
        return worker!.request({
          operation: request.operation as AuthOperation,
          body: request.body,
          signal: request.signal,
          anthropicBeta: request.headers["anthropic-beta"],
        });
      },
    );
    writeSync(
      4,
      JSON.stringify({
        ready: true,
        provider: fixed.provider,
        credentialID: selected.credentialID,
        method: selected.method,
        operation,
        guestPrepared: fixed.guestDirectory !== null,
        guestDirectory: fixed.guestDirectory,
      }) + "\n",
    );
    closeSync(4);
    await operations.closed;
  } catch {
    process.stderr.write("OpenCode authentication worker unavailable\n");
    process.exitCode = 1;
  } finally {
    operations?.close();
    await worker?.close();
  }
}

if (import.meta.main) await runWorker();
