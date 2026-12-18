import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { TLSSocket, createSecureContext } from "node:tls";
import type { AddressInfo, Socket } from "node:net";
import { readBoundedBody } from "./streams";
export interface ScopedHttpRequest {
  method: string;
  path: string;
  body: Uint8Array;
  signal: AbortSignal;
  accept?: string;
}
export interface GithubUpstream {
  (request: ScopedHttpRequest): Promise<Response>;
}
export const httpLimits = {
  request: 256 * 1024,
  response: 16 * 1024 * 1024,
  requests: 256,
  sockets: 8,
};
async function bounded(
  stream: AsyncIterable<Uint8Array>,
  limit: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw Error("GitHub HTTP limit");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
// Not a CONNECT tunnel: TLS terminates here and only validated typed-operation requests leave.
export async function startGithubTls(options: {
  key: string;
  cert: string;
  authority?: "api.github.com" | "github.com";
  validate: (request: ScopedHttpRequest) => void;
  observe?: (
    request: ScopedHttpRequest,
    response: Uint8Array,
  ) => Uint8Array | void;
  upstream: GithubUpstream;
}): Promise<{ port: number; close: () => Promise<void> }> {
  if (typeof Bun !== "undefined") {
    const [major, minor, patch] = Bun.version.split(".").map(Number);
    if (
      major! < 1 ||
      (major === 1 && (minor! < 4 || (minor === 4 && patch! < 4)))
    )
      throw Error("GitHub TLS host worker requires Bun >= 1.4.4");
  }
  const context = createSecureContext({
    key: options.key,
    cert: options.cert,
    minVersion: "TLSv1.2",
  });
  const authority = options.authority ?? "api.github.com";
  const sockets = new Set<Socket>();
  const abort = new AbortController();
  let count = 0;
  let running = 0;
  const server = createServer(
    { maxHeaderSize: 16384 },
    (_incoming, outgoing) => {
      outgoing.writeHead(403);
      outgoing.end();
    },
  );
  server.maxConnections = httpLimits.sockets;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.setTimeout(30000, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });
  async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
    let active = false;
    try {
      if (running >= 4) throw Error("GitHub request concurrency limit");
      running++;
      active = true;
      if (
        ++count > httpLimits.requests ||
        ![authority, `${authority}:443`].includes(incoming.headers.host ?? "")
      )
        throw Error("GitHub authority denied");
      const body = await bounded(incoming, httpLimits.request);
      const accept =
        typeof incoming.headers.accept === "string" &&
        /^(application\/vnd\.github\.[a-z0-9.+-]+|application\/json)$/.test(
          incoming.headers.accept,
        )
          ? incoming.headers.accept
          : "application/vnd.github+json";
      const request = {
        method: incoming.method ?? "",
        path: incoming.url ?? "",
        body,
        signal: abort.signal,
        accept,
      };
      options.validate(request);
      const response = await options.upstream(request);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw Error("GitHub redirects unsupported/denied");
      }
      let bytes: Uint8Array = await readBoundedBody(
        response.body,
        httpLimits.response,
      );
      bytes = options.observe?.(request, bytes) ?? bytes;
      const headers: Record<string, string | number> = {
        "content-type":
          response.headers.get("content-type") ?? "application/json",
        "content-length": bytes.length,
      };
      const link = response.headers.get("link");
      if (link) {
        if (link.length > 4096) throw Error("Pagination header limit");
        const urls = [...link.matchAll(/<([^>]+)>/g)].map(
          (match) => new URL(match[1]!),
        );
        if (!urls.length) throw Error("Unsupported pagination header");
        for (const url of urls) {
          if (
            url.origin !== "https://api.github.com" ||
            url.username ||
            url.password ||
            url.hash ||
            url.pathname !==
              new URL(request.path, "https://api.github.com").pathname
          )
            throw Error("Cross-scope pagination denied");
          options.validate({
            method: "GET",
            path: url.pathname + url.search,
            body: new Uint8Array(),
            signal: abort.signal,
          });
        }
        headers.link = link;
      }
      outgoing.writeHead(response.status, headers);
      outgoing.end(bytes);
    } catch {
      if (outgoing.headersSent) outgoing.destroy();
      else {
        outgoing.writeHead(403, { "content-type": "application/json" });
        outgoing.end('{"message":"Scoped GitHub route refused"}');
      }
    } finally {
      if (active) running--;
    }
  }
  server.on("connect", (incoming, socket, head) => {
    if (incoming.url !== `${authority}:443` || head.length) {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = new TLSSocket(socket, {
      isServer: true,
      secureContext: context,
    });
    secure.on("error", () => socket.destroy());
    const parser = createServer(
      { maxHeaderSize: 16384 },
      (request, response) => {
        void serve(request, response);
      },
    );
    parser.on("clientError", () => secure.destroy());
    parser.emit("connection", secure);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      abort.abort();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
export function githubUpstream(
  token: string,
  network: (url: string | URL, init: RequestInit) => Promise<Response> = fetch,
): GithubUpstream {
  if (!token || /[\r\n\0]/.test(token)) throw Error("Invalid host credential");
  return async (request) => {
    const response = await network(`https://api.github.com${request.path}`, {
      method: request.method,
      body: request.method === "GET" ? undefined : new Uint8Array(request.body),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: request.accept ?? "application/vnd.github+json",
        "user-agent": "agent-safe-scoped-github",
        "x-github-api-version": "2022-11-28",
      },
      redirect: "manual",
      signal: request.signal,
    });
    // Only signed download URLs obtained from this authenticated exact run/job-log request.
    if (
      response.status === 302 &&
      request.method === "GET" &&
      /^\/repos\/[^/]+\/[^/]+\/actions\/(runs|jobs)\/[0-9]+\/logs(?:\?|$)/.test(
        request.path,
      )
    ) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw Error("Missing scoped log download");
      const target = new URL(location);
      const knownHost =
        target.hostname.endsWith(".blob.core.windows.net") ||
        target.hostname === "pipelines.actions.githubusercontent.com" ||
        target.hostname === "results-receiver.actions.githubusercontent.com";
      if (
        !knownHost ||
        target.protocol !== "https:" ||
        target.username ||
        target.password ||
        (target.port && target.port !== "443") ||
        target.hash ||
        !target.search
      )
        throw Error(
          "Unsupported scoped Actions log storage; no generic download fallback",
        );
      return network(target, {
        redirect: "manual",
        signal: request.signal,
        headers: { "user-agent": "agent-safe-scoped-github" },
      });
    }
    return response;
  };
}
