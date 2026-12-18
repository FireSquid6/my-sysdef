import { Socket } from "node:net";
import { Readable, type Writable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

export type AccessForward = (
  body: Uint8Array,
  signal: AbortSignal,
) => Promise<Uint8Array>;

/** Guest trusted bootstrap owns this pipe pair, never a native client or shell tool. */
export function createAccessPipeForwarder(input: Readable, output: Writable) {
  let pending:
    | { resolve(value: Uint8Array): void; reject(error: Error): void }
    | undefined;
  let buffer = "";
  let closed = false;
  const close = () => {
    closed = true;
    pending?.reject(Error("Request channel failed"));
    pending = undefined;
    input.destroy();
    output.destroy();
  };

  input.setEncoding("utf8");
  void (async () => {
    for await (const chunk of input) {
      buffer += chunk;
      if (buffer.length > 7 * 1048576 || !pending) return close();
      const end = buffer.indexOf("\n");
      if (end < 0) continue;
      if (end !== buffer.length - 1) return close();
      const waiting = pending;
      pending = undefined;
      const response = buffer.slice(0, end);
      buffer = "";
      try {
        JSON.parse(response);
        waiting.resolve(Buffer.from(response));
      } catch {
        waiting.reject(Error("Invalid request response"));
        return close();
      }
    }
    close();
  })().catch(close);
  output.on("error", close);
  const forward: AccessForward = async (body, signal) => {
    if (closed || pending || body.length > 16384)
      throw Error("Request channel unavailable");
    signal.throwIfAborted();
    signal.addEventListener("abort", close, { once: true });
    try {
      return await new Promise<Uint8Array>((resolve, reject) => {
        pending = { resolve, reject };
        output.write(Buffer.concat([body, Buffer.from("\n")]), (error) => {
          if (error) close();
        });
      });
    } finally {
      signal.removeEventListener("abort", close);
    }
  };
  return { forward, close };
}

/** In-namespace request-only HTTP endpoint; never a model proxy or host approval endpoint. */
export async function startAccessRelay(options: {
  session: string;
  forward: AccessForward;
}) {
  let closed = false;
  let active = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 16384,
    async fetch(request) {
      const unavailable = () => Response.json({ status: "unavailable" });
      const url = new URL(request.url);
      if (
        request.method !== "POST" ||
        url.pathname !== "/request-access" ||
        url.search ||
        closed ||
        active
      )
        return unavailable();
      active = true;
      try {
        const reader = request.body?.getReader();
        if (!reader) return Response.json({ status: "denied" });
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 16384) {
            await reader.cancel();
            return Response.json({ status: "denied" });
          }
          chunks.push(value);
        }
        const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const keys = Object.keys(message).sort().join(",");
        const requestOnly =
          message.op === "request" && keys === "op,request,session";
        const lookupOnly =
          ["status", "take"].includes(message.op) &&
          keys === "id,op,session" &&
          typeof message.id === "string" &&
          message.id.length <= 64;
        if (
          message.session !== options.session ||
          (!requestOnly && !lookupOnly)
        )
          return Response.json({ status: "denied" });
        const response = await options.forward(
          Buffer.from(JSON.stringify(message)),
          request.signal,
        );
        if (response.length > 7 * 1048576) throw Error("Response too large");
        const parsed = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(response),
        );
        return Response.json(parsed, {
          headers: { "cache-control": "no-store" },
        });
      } catch {
        return unavailable();
      } finally {
        active = false;
      }
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/request-access`,
    async close() {
      closed = true;
      await server.stop(true);
    },
  };
}

export async function startAccessRelayFd(options: {
  session: string;
  readFd: number;
  writeFd: number;
}) {
  if (Bun.version !== "1.4.4")
    throw Error("Access FIFO relay requires validated Bun 1.4.4");
  if (
    ![options.readFd, options.writeFd].every(
      (descriptor) => Number.isSafeInteger(descriptor) && descriptor >= 3,
    ) ||
    options.readFd === options.writeFd
  )
    throw Error("Invalid request relay pipes");
  // fromWeb cancels pending FIFO reads on destroy; async-iterator wrapping does not.
  const pipe = createAccessPipeForwarder(
    Readable.fromWeb(
      Bun.file(
        options.readFd,
      ).stream() as unknown as NodeReadableStream<Uint8Array>,
    ),
    new Socket({ fd: options.writeFd, readable: false, writable: true }),
  );
  const relay = await startAccessRelay({
    session: options.session,
    forward: pipe.forward,
  });
  return {
    url: relay.url,
    async close() {
      pipe.close();
      await relay.close();
    },
  };
}
