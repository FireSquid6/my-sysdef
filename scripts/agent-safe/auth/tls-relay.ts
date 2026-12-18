import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { TLSSocket, createSecureContext } from "node:tls";
import { Readable } from "node:stream";
import { zstdDecompressSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import {
  transportLimits, modelHeaderNames, validateModelRequest,
  type ModelOperation, type ModelRequest, type ModelPolicy,
} from "./transport.ts";

const paths: Record<string, ModelOperation> = {
  "api.anthropic.com/v1/messages": "anthropic.messages",
  "api.anthropic.com/v1/messages?beta=true": "anthropic.betaMessages",
  "platform.claude.com/v1/oauth/token": "anthropic.refresh",
  "chatgpt.com/backend-api/codex/responses": "codex.responses",
  "api.openai.com/v1/responses": "openai.responses",
  "auth.openai.com/oauth/token": "codex.refresh",
};
const authorities = new Set([
  "api.anthropic.com:443", "platform.claude.com:443", "chatgpt.com:443", "auth.openai.com:443", "api.openai.com:443",
]);
const retainedHeaders = new Set<string>(modelHeaderNames);

export function operationForTarget(authority: string, method: string, path: string): ModelOperation {
  if (!authorities.has(authority) || method !== "POST" || !path.startsWith("/")) {
    throw new Error("Route denied");
  }
  const key = authority.slice(0, -4) + path;
  if (!Object.hasOwn(paths, key)) throw new Error("Route denied");
  return paths[key];
}

export function decodeModelBody(
  operation: ModelOperation, encoding: string | string[] | undefined, body: Buffer,
): Buffer {
  if (body.byteLength > transportLimits.requestBytes) throw new Error("Request limit");
  if (encoding === undefined) return body;
  if (encoding !== "zstd" || !["codex.responses", "openai.responses"].includes(operation)) {
    throw new Error("Encoding denied");
  }
  return zstdDecompressSync(body, { maxOutputLength: transportLimits.requestBytes });
}

const refusalReasons = new Set([
  "Route denied", "Authority mismatch", "Request limit", "Encoding denied", "Invalid model JSON",
  "Unsupported model operation", "Model denied", "Unsupported request header", "Invalid request headers",
  "Invalid request size", "Invalid refresh content type", "Invalid refresh body", "Duplicate refresh field",
]);

export async function serveOperation(
  authority: string, incoming: IncomingMessage, outgoing: ServerResponse,
  handle: (request: ModelRequest) => Promise<Response>, policy: ModelPolicy,
  onRefusal?: (reason: string) => void,
): Promise<void> {
  const abort = new AbortController();
  outgoing.on("close", () => abort.abort());
  try {
    if (incoming.headers.host !== authority.slice(0, -4) && incoming.headers.host !== authority) {
      throw new Error("Authority mismatch");
    }
    const operation = operationForTarget(authority, incoming.method ?? "", incoming.url ?? "");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of incoming) {
      bytes += chunk.length;
      if (bytes > transportLimits.requestBytes) throw new Error("Request limit");
      chunks.push(chunk);
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (!retainedHeaders.has(name)) continue;
      if (typeof value !== "string") throw new Error("Invalid header");
      headers[name] = value;
    }
    const body = decodeModelBody(operation, incoming.headers["content-encoding"], Buffer.concat(chunks));
    const request = { operation, headers, body, signal: abort.signal };
    const validated = validateModelRequest(request, policy);
    const response = await handle({ ...request, headers: Object.fromEntries(validated.headers), body: validated.body });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) { outgoing.end(); return; }
    const stream = Readable.from(response.body);
    outgoing.on("close", () => stream.destroy());
    stream.on("error", () => outgoing.destroy());
    stream.pipe(outgoing);
  } catch (error) {
    const reason = error instanceof Error && refusalReasons.has(error.message) ? error.message : "Operation failed";
    onRefusal?.(reason);
    if (outgoing.headersSent) { outgoing.destroy(); return; }
    outgoing.writeHead(403, { "content-type": "text/plain", connection: "close" });
    outgoing.end("Model route refused");
  }
}

/** Loopback TLS-termination prototype. Never opens an upstream socket or raw tunnel. */
export async function startTlsRelay(options: {
  key: string; cert: string; policy: ModelPolicy;
  onRefusal?: (reason: string) => void;
  handle: (request: ModelRequest) => Promise<Response>;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const context = createSecureContext({ key: options.key, cert: options.cert, minVersion: "TLSv1.2" });
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer({ maxHeaderSize: 16 * 1024 }, (_incoming, outgoing) => {
    outgoing.writeHead(403);
    outgoing.end("CONNECT with TLS required");
  });
  server.maxConnections = 16;
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("connect", (incoming, socket, head) => {
    const authority = incoming.url ?? "";
    if (!authorities.has(authority) || head.length) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
    secure.on("error", () => socket.destroy());
    const parser = createServer({ maxHeaderSize: 16 * 1024 }, (request, response) => {
      void serveOperation(authority, request, response, options.handle, options.policy, options.onRefusal);
    });
    parser.maxRequestsPerSocket = 1;
    parser.on("clientError", () => secure.destroy());
    parser.emit("connection", secure);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
