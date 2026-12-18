import { repository } from "./parser";
import { readBoundedBody } from "./streams";
export function repositoryId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_+=/-]{1,256}$/.test(value))
    throw Error("Immutable GitHub repository node ID required");
  return value;
}
// Host-only fixed metadata lookup; no agent-selected URL or redirect resolution.
export async function lookupRepositoryId(
  repo: string,
  token: string,
  network: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
): Promise<string> {
  const canonical = repository(repo);
  if (!token || /[\r\n\0]/.test(token))
    throw Error("Host credential unavailable");
  const response = await network(`https://api.github.com/repos/${canonical}`, {
    headers: {
      authorization: `Bearer ${token}`,
      "user-agent": "agent-safe-repository-identity",
    },
    redirect: "manual",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error("Repository identity unavailable or redirected");
  }
  let value: { full_name?: string; node_id?: string };
  try {
    value = JSON.parse(
      (await readBoundedBody(response.body, 1024 * 1024)).toString("utf8"),
    );
  } catch {
    throw Error("Repository identity unverifiable");
  }
  if (
    !value ||
    typeof value.full_name !== "string" ||
    repository(value.full_name) !== canonical
  )
    throw Error("Canonical repository changed");
  return repositoryId(value.node_id);
}
