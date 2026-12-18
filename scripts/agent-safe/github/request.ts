import { repository } from "./parser";
import { validateWorkerJob, type WorkerJob } from "./worker-protocol";
export function githubEnvelope(
  value: unknown,
  session: string,
): {
  job: Exclude<WorkerJob, { kind: "identity" }>;
  repository?: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid GitHub request");
  const request = value as Record<string, unknown>;
  if (
    request.session !== session ||
    typeof request.kind !== "string" ||
    !["gh", "git-refs", "git-fetch", "git-push", "git-view"].includes(
      request.kind,
    )
  )
    throw Error("Wrong GitHub session or unsupported request-only operation");
  const { session: _session, repository: selected, ...payload } = request;
  const target =
    selected !== undefined || request.kind !== "gh"
      ? repository(selected as string)
      : undefined;
  const job =
    request.kind === "gh"
      ? {
          ...payload,
          ...(selected !== undefined
            ? { repository: repository(selected as string) }
            : {}),
        }
      : payload;
  validateWorkerJob(job);
  if (job.kind === "identity")
    throw Error("Host identity discovery is not a guest operation");
  return { job, repository: target };
}

export function githubRequest(
  value: unknown,
  session: string,
  workspace: string,
): Exclude<WorkerJob, { kind: "identity" }> {
  const envelope = githubEnvelope(value, session);
  if (envelope.job.kind !== "gh" && envelope.repository !== workspace)
    throw Error("Cross-repository Git transport unsupported");
  return envelope.job;
}
