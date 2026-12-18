import { Agent, createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { Duplex, Readable, Writable } from "node:stream";
import { serveOperation } from "./tls-relay.ts";
import {
  validateModelRequest, modelResponseHeaderNames, transportLimits, type ModelPolicy, type ModelRequest,
} from "./transport.ts";

export interface OperationPipe {
  input: AsyncIterable<Uint8Array>;
  write: (data: Uint8Array) => void | Promise<void>;
}

function pipeDuplex(pipe: OperationPipe): Duplex {
  return Duplex.from({
    readable: pipe.input instanceof Readable ? pipe.input : Readable.from(pipe.input),
    writable: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        const send = async () => {
          for (let offset = 0; offset < chunk.length; offset += 64 * 1024) {
            await pipe.write(chunk.subarray(offset, offset + 64 * 1024));
          }
        };
        void send().then(() => callback(), () => callback(new Error("Operation pipe failed")));
      },
    }),
  });
}

/** HTTP framing uses the platform parser; these pipes are not a raw network proxy. */
export function servePipeOperations(
  pipe: OperationPipe, policy: ModelPolicy, handle: (request: ModelRequest) => Promise<Response>,
  onRefusal?: (reason: string) => void,
): { close: () => void; closed: Promise<void> } {
  const stream = pipeDuplex(pipe);
  const snapshot = { ...policy, operations: [...policy.operations], models: [...policy.models] };
  const server = createServer({ maxHeaderSize: 16 * 1024 }, (incoming, outgoing) => {
    const host = incoming.headers.host ?? "";
    const authority = host.includes(":") ? host : `${host}:443`;
    void serveOperation(authority, incoming, outgoing, handle, snapshot, onRefusal);
  });
  server.on("clientError", () => stream.destroy());
  const closed = new Promise<void>(resolve => {
    stream.on("close", resolve);
    stream.on("error", () => stream.destroy());
  });
  server.emit("connection", stream);
  return { close: () => stream.destroy(), closed };
}

function terminalEvents(operation: ModelRequest["operation"]): (chunk: Uint8Array) => boolean {
  const names = new Set(operation.startsWith("anthropic.") ? ["message_stop"]
    : ["response.completed", "response.failed", "response.incomplete"]);
  let line = "";
  let event = "";
  let data = false;
  let terminal = false;
  return chunk => {
    for (const byte of chunk) {
      if (byte !== 10) { if (line.length < 128) line += String.fromCharCode(byte); continue; }
      const field = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!field) {
        if (data && names.has(event)) terminal = true;
        event = ""; data = false;
      } else if (field.startsWith("event:")) {
        event = field.slice(6).replace(/^ /, "");
      } else if (field.startsWith("data:")) data = true;
      line = "";
    }
    return terminal;
  };
}

function pipeResponseBody(
  incoming: IncomingMessage, terminal: () => boolean,
  observe: (chunk: Uint8Array) => void, fail: () => void,
) {
  // Node and Bun expose different TypeScript declarations for the same Web Streams API.
  const reader = (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>).getReader();
  let pending: ReturnType<typeof reader.read> | undefined;
  let cancelled = false;
  let finished = false;
  let received = 0;
  const read = (): ReturnType<typeof reader.read> => {
    if (finished) return Promise.resolve({ done: true, value: undefined });
    return pending ??= reader.read().then(next => {
      pending = undefined;
      if (next.done) { finished = true; reader.releaseLock(); }
      else {
        received += next.value.byteLength;
        if (received > transportLimits.responseBytes) throw new Error("Operation response limit");
        observe(next.value);
      }
      return next;
    });
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await read();
        if (cancelled) return;
        if (next.done) controller.close(); else controller.enqueue(next.value);
      } catch {
        if (!cancelled) controller.error(new Error("Operation response failed"));
        incoming.destroy(); fail();
      }
    },
    async cancel() {
      cancelled = true;
      if (incoming.complete || terminal()) {
        // Native SDKs stop at terminal SSE before HTTP EOF; drain bounded framing to release Agent's socket.
        try { while (!(await read()).done) {} } catch { incoming.destroy(); fail(); }
      } else {
        await reader.cancel().catch(() => undefined);
        incoming.destroy(); fail();
      }
    },
  }, { highWaterMark: 0 });
}

/** One persistent anonymous pipe pair per session; a broken/aborted pipe is never replaced. */
export function createPipeForwarder(
  pipe: OperationPipe, policy: ModelPolicy,
): { forward: (request: ModelRequest) => Promise<Response>; close: () => void } {
  const stream = pipeDuplex(pipe);
  // Keep Agent's native reuse/listener cleanup; pipe lifetime is owned by the session, not TCP keepalive.
  Object.assign(stream, {
    setKeepAlive: () => stream, setTimeout: () => stream,
    ref: () => stream, unref: () => stream,
  });
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxTotalSockets: 1 });
  // Every validated provider operation uses this physical pipe, not an origin-specific TCP pool.
  agent.getName = () => "agent-safe-operation-pipe";
  stream.on("error", () => agent.destroy());
  let connected = false;
  agent.createConnection = (_options, callback) => {
    if (connected || stream.destroyed) {
      callback?.(new Error("Operation pipe unavailable"), stream);
      return undefined;
    }
    connected = true;
    return stream;
  };
  const snapshot = { ...policy, operations: [...policy.operations], models: [...policy.models] };
  // shortcut: one active operation per pipe; use a multiplexed lane for concurrent native model/refresh jobs.
  let active = false;
  return {
    close() { agent.destroy(); stream.destroy(); },
    async forward(request) {
      if (active) throw new Error("Operation pipe busy");
      const { url, headers, body } = validateModelRequest(request, snapshot);
      request.signal.throwIfAborted();
      active = true;
      const target = new URL(url);
      return new Promise<Response>((resolve, reject) => {
        let incomingResponse: IncomingMessage | undefined;
        let terminal = false;
        const observe = terminalEvents(request.operation);
        const abort = () => {
          if (!incomingResponse?.complete && !terminal) outgoing.destroy(new Error("Operation aborted"));
        };
        const cleanup = () => { active = false; request.signal.removeEventListener("abort", abort); };
        const outgoing = httpRequest({
          method: "POST", host: target.hostname, port: 443, path: target.pathname + target.search,
          headers: { ...Object.fromEntries(headers), "content-length": String(body.byteLength) },
          agent,
        }, incoming => {
          incomingResponse = incoming;
          incoming.on("end", cleanup);
          incoming.on("close", cleanup);
          const responseHeaders = new Headers();
          for (const name of modelResponseHeaderNames) {
            const value = incoming.headers[name];
            if (typeof value === "string") responseHeaders.set(name, value);
          }
          const sse = responseHeaders.get("content-type")?.startsWith("text/event-stream");
          const body = pipeResponseBody(incoming, () => terminal, chunk => {
            if (sse) terminal = observe(chunk);
          }, () => stream.destroy());
          resolve(new Response(body, { status: incoming.statusCode ?? 502, headers: responseHeaders }));
        });
        outgoing.on("error", () => {
          cleanup();
          stream.destroy();
          reject(new Error("Operation pipe failed"));
        });
        request.signal.addEventListener("abort", abort, { once: true });
        if (request.signal.aborted) abort();
        outgoing.end(body);
      });
    },
  };
}
