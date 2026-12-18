import { dlopen } from "bun:ffi";
import { Socket } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createPipeForwarder } from "./pipe-transport.ts";
import { startTlsRelay } from "./tls-relay.ts";
import type { ModelPolicy } from "./transport.ts";
import { startAccessRelayFd } from "../approvals/relay.ts";

/** Run at trusted guest entry before version probes; exec'd native children need not stay nondumpable. */
export function hardenBootstrapProcess(): void {
  if (process.platform !== "linux" || Bun.version !== "1.4.4") {
    throw new Error("Bootstrap hardening requires validated Linux Bun 1.4.4");
  }
  const libc = dlopen("libc.so.6", {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
  });
  const PR_SET_DUMPABLE = 4;
  const PR_GET_DUMPABLE = 3;
  try {
    if (libc.symbols.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) !== 0
      || libc.symbols.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) !== 0) {
      throw new Error("Bootstrap process hardening failed");
    }
  } finally { libc.close(); }
}

/** Called only by a trusted, packaged namespace bootstrap with a validated adapter launch. */
export async function runNativeThroughRelay(options: {
  argv: string[]; env: Record<string, string>; cwd: string;
  key: string; cert: string; caPath: string; policy: ModelPolicy;
  readFd: number; writeFd: number;
  access?: { readFd: number; writeFd: number; session: string };
}): Promise<number> {
  hardenBootstrapProcess();
  if (![options.readFd, options.writeFd].every(fd => Number.isInteger(fd) && fd >= 3)
    || options.readFd === options.writeFd || !options.argv[0]?.startsWith("/")) {
    throw new Error("Invalid trusted relay bootstrap");
  }
  // fromWeb cancels pending FIFO reads; async-iterator wrapping hangs teardown on Bun 1.4.4.
  const input = Readable.fromWeb(
    Bun.file(options.readFd).stream() as unknown as NodeReadableStream<Uint8Array>,
  );
  const output = new Socket({ fd: options.writeFd, readable: false, writable: true });
  const pipe = createPipeForwarder({ input, write: data => new Promise<void>((resolve, reject) => {
    output.write(data, error => error ? reject(new Error("Relay write failed")) : resolve());
  }) }, options.policy);
  let relay: Awaited<ReturnType<typeof startTlsRelay>> | undefined;
  let access: Awaited<ReturnType<typeof startAccessRelayFd>> | undefined;
  try {
    relay = await startTlsRelay({ ...options, handle: pipe.forward });
    if (options.access) {
      const descriptors = [
        options.readFd, options.writeFd, options.access.readFd, options.access.writeFd,
      ];
      if (new Set(descriptors).size !== 4) throw new Error("Relay pipe descriptors must be distinct");
      access = await startAccessRelayFd(options.access);
    }
    const env = { ...options.env };
    for (const name of [
      "AGENT_SAFE_RELAY_READ_FD", "AGENT_SAFE_RELAY_WRITE_FD",
      "AGENT_SAFE_ACCESS_READ_FD", "AGENT_SAFE_ACCESS_WRITE_FD",
      "AGENT_SAFE_GITHUB_READ_FD", "AGENT_SAFE_GITHUB_WRITE_FD",
      "AGENT_SAFE_ACCESS_URL", "AGENT_SAFE_SESSION",
      "AGENT_SAFE_REQUEST_FD", "AGENT_SAFE_RESPONSE_FD",
      "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    ]) delete env[name];
    Object.assign(env, {
      HTTP_PROXY: `http://127.0.0.1:${relay.port}`, HTTPS_PROXY: `http://127.0.0.1:${relay.port}`,
      ALL_PROXY: `http://127.0.0.1:${relay.port}`, NO_PROXY: "", NODE_EXTRA_CA_CERTS: options.caPath,
    });
    if (access) {
      Object.assign(env, { AGENT_SAFE_ACCESS_URL: access.url, AGENT_SAFE_SESSION: options.access!.session });
    }
    // No extra stdio is passed: native clients must not inherit any bootstrap operation pipes.
    const child = Bun.spawn(options.argv, {
      cwd: options.cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const stop = () => child.kill();
    input.on("error", stop);
    input.on("end", stop);
    output.on("error", stop);
    return await child.exited;
  } finally {
    pipe.close();
    await access?.close();
    await relay?.close();
    input.destroy();
    output.destroy();
  }
}
