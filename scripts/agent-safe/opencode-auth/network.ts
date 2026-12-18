import type { SupportedMethod } from "./protocol.ts";
import { rootCertificates } from "node:tls";

export type Upstream = (url: string, init: RequestInit) => Promise<Response>;

export function directFetch(underlying: typeof fetch): Upstream {
  if (process.versions.bun !== "1.4.4")
    throw new Error("OpenCode auth requires pinned Bun 1.4.4");
  return (url, init) => {
    // Bun 1.4.4 supports false; older declaration sets only admit a proxy URL.
    const direct = {
      ...init,
      proxy: false,
      redirect: "error",
      tls: { ca: rootCertificates, rejectUnauthorized: true },
    } as RequestInit;
    return underlying(url, direct);
  };
}

// Install only in the dedicated host worker process, never a shared host agent.
export function nativeRefreshFetch(
  underlying: Upstream,
  method: SupportedMethod,
): typeof fetch {
  const endpoint =
    method === "chatgpt-token-sharing"
      ? "https://auth.openai.com/api/accounts/oauth/token"
      : method === "key"
        ? undefined
        : "https://auth.openai.com/oauth/token";
  return Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit) => {
      if (
        !endpoint ||
        String(input) !== endpoint ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        Buffer.byteLength(init.body) > 64 * 1024 ||
        new URLSearchParams(init.body).get("grant_type") !== "refresh_token"
      ) {
        throw new Error("Unsupported native refresh request");
      }
      const response = await underlying(endpoint, init);
      const reader = response.body?.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      try {
        if (reader)
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.length;
            if (size > 64 * 1024)
              throw new Error("Native refresh response limit");
            parts.push(part.value);
          }
        return new Response(Buffer.concat(parts), {
          status: response.status,
          headers: { "content-type": "application/json" },
        });
      } finally {
        await reader?.cancel();
      }
    },
    {
      preconnect: () => {
        throw new Error("Native preconnect denied");
      },
    },
  );
}
