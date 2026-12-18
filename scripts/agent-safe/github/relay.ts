import { Socket } from "node:net";
import { Readable, type Writable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { githubEnvelope } from "./request";
import { readBoundedBody } from "./streams";

const packetLimit = 12 * 1024 * 1024;
const chunkLimit = 64 * 1024;
export type GithubForward = (
  body: Uint8Array,
  signal: AbortSignal,
) => Promise<Uint8Array>;

function jsonPacket(bytes: Uint8Array) {
  if (bytes.length > packetLimit || bytes.includes(10))
    throw Error("GitHub packet limit/framing");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
async function* packets(input: Readable, singleReply = false) {
  let chunks: Buffer[] = [],
    size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      if (singleReply && end >= 0 && end !== bytes.length - 1)
        throw Error("Unsolicited GitHub response");
      const part = bytes.subarray(offset, end < 0 ? bytes.length : end);
      chunks.push(part);
      size += part.length;
      if (size > packetLimit || chunks.length > 4096)
        throw Error("GitHub frame limit");
      if (end < 0) break;
      const frame = Buffer.concat(chunks, size);
      chunks = [];
      size = 0;
      jsonPacket(frame);
      yield frame;
      offset = end + 1;
    }
  }
  if (size) throw Error("Truncated GitHub frame");
}
async function writeChunks(
  write: (bytes: Uint8Array) => Promise<void>,
  bytes: Uint8Array,
) {
  for (let offset = 0; offset < bytes.length; offset += chunkLimit)
    await write(bytes.subarray(offset, offset + chunkLimit));
}

/** One raw JSON line each way; cancellation closes the lane so late replies cannot be reused. */
export function createGithubPipeForwarder(input: Readable, output: Writable) {
  let pending:
    | { resolve(value: Uint8Array): void; reject(error: Error): void }
    | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    pending?.reject(Error("Scoped GitHub request channel unavailable"));
    pending = undefined;
    input.destroy();
    output.destroy();
  };
  void (async () => {
    for await (const frame of packets(input, true)) {
      if (!pending) throw Error("Unsolicited GitHub response");
      const waiting = pending;
      pending = undefined;
      waiting.resolve(frame);
    }
    close();
  })().catch(close);
  output.on("error", close);
  const forward: GithubForward = async (body, signal) => {
    if (closed || pending || body.includes(10))
      throw Error("Scoped GitHub request channel unavailable");
    jsonPacket(body);
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        pending = { resolve, reject };
        const write = (bytes: Uint8Array) =>
          new Promise<void>((done, failed) => {
            if (closed) {
              failed(Error("GitHub channel closed"));
              return;
            }
            output.write(bytes, (error) => (error ? failed(error) : done()));
          });
        void writeChunks(write, Buffer.concat([body, Buffer.from("\n")])).catch(
          close,
        );
      });
    } finally {
      signal.removeEventListener("abort", close);
    }
  };
  return { forward, close };
}

/** The reader never awaits a job: EOF must cancel even a synchronous native Git worker. */
export function serveGithubChannel(
  input: Readable,
  write: (bytes: Uint8Array) => Promise<void>,
  handle: GithubForward,
) {
  const abort = new AbortController(),
    completion = Promise.withResolvers<void>();
  let stopped = false,
    readerDone = false,
    pending = 0,
    chain = Promise.resolve();
  const finish = () => {
    if (readerDone && pending === 0) completion.resolve();
  };
  const stop = () => {
    if (!stopped) {
      stopped = true;
      abort.abort();
      input.destroy();
    }
    finish();
  };
  void (async () => {
    try {
      for await (const frame of packets(input)) {
        if (stopped || pending >= 2) throw Error("GitHub channel queue limit");
        pending++;
        chain = chain
          .then(async () => {
            if (stopped) return;
            let response: Uint8Array;
            try {
              response = await handle(frame, abort.signal);
            } catch {
              response = Buffer.from(
                '{"error":"Scoped GitHub unavailable or denied"}',
              );
            }
            if (stopped) return;
            jsonPacket(response);
            await writeChunks(
              async (bytes) => {
                if (stopped) throw Error("GitHub channel closed");
                await write(bytes);
              },
              Buffer.concat([response, Buffer.from("\n")]),
            );
          })
          .catch(stop)
          .finally(() => {
            pending--;
            finish();
          });
      }
    } catch {
      stop();
    } finally {
      readerDone = true;
      stop();
      finish();
    }
  })();
  return {
    closed: completion.promise,
    async close() {
      stop();
      await completion.promise;
    },
  };
}

/** Namespace-local request transport only; the host service binds workspace, account and approvals. */
export async function startGithubRelay(options: {
  session: string;
  forward: GithubForward;
}) {
  if (
    typeof options.session !== "string" ||
    !options.session ||
    options.session.length > 256 ||
    /[\x00-\x1f\x7f]/.test(options.session)
  )
    throw Error("Invalid GitHub relay session");
  let closed = false,
    active = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: packetLimit,
    async fetch(request) {
      const denied = () =>
        Response.json(
          { error: "Scoped GitHub unavailable or denied" },
          { status: 403, headers: { "cache-control": "no-store" } },
        );
      const url = new URL(request.url);
      if (
        closed ||
        active ||
        request.method !== "POST" ||
        url.hostname !== "127.0.0.1" ||
        url.pathname !== "/github" ||
        url.search
      )
        return denied();
      active = true;
      try {
        const body = await readBoundedBody(request.body, packetLimit),
          message = jsonPacket(body);
        githubEnvelope(message, options.session);
        const result = await options.forward(
          Buffer.from(JSON.stringify(message)),
          request.signal,
        );
        return Response.json(jsonPacket(result), {
          headers: { "cache-control": "no-store" },
        });
      } catch {
        return denied();
      } finally {
        active = false;
      }
    },
  });
  return {
    port: server.port!,
    async close() {
      closed = true;
      await server.stop(true);
    },
  };
}

export async function startGithubRelayFd(options: {
  session: string;
  readFd: number;
  writeFd: number;
}) {
  if (Bun.version !== "1.4.4")
    throw Error("GitHub FIFO relay requires validated Bun 1.4.4");
  if (
    ![options.readFd, options.writeFd].every(
      (fd) => Number.isSafeInteger(fd) && fd >= 3,
    ) ||
    options.readFd === options.writeFd
  )
    throw Error("Invalid GitHub relay pipes");
  // fromWeb cancels pending FIFO reads on destroy; async-iterator wrapping does not.
  const pipe = createGithubPipeForwarder(
    Readable.fromWeb(
      Bun.file(
        options.readFd,
      ).stream() as unknown as NodeReadableStream<Uint8Array>,
    ),
    new Socket({ fd: options.writeFd, readable: false, writable: true }),
  );
  try {
    const relay = await startGithubRelay({
      session: options.session,
      forward: pipe.forward,
    });
    return {
      port: relay.port,
      async close() {
        pipe.close();
        await relay.close();
      },
    };
  } catch (error) {
    pipe.close();
    throw error;
  }
}
