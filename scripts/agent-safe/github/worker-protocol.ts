import type { Policy } from "./broker";
import { branch, oid, parseGh, repository } from "./parser";
import type { WorkerBudget, WorkerReadback } from "./bounds";
export interface WorkerTools {
  bun: string;
  python: string;
  gh: string;
  git: string;
  systemdRun: string;
  systemctl: string;
}
export interface WorkerIdentity {
  repository: string;
  repositoryId: string;
  account: string;
}
export interface WorkerLaunch {
  session: string;
  workspace: string;
  policy: Policy;
  ghConfigDirectory: string;
  tls: { key: string; cert: string; ca: string };
  keyringSocket?: string;
  account?: string;
  repositoryId?: string;
}
export type WorkerJob =
  | { kind: "identity" }
  | { kind: "gh"; argv: string[]; repository?: string; reason?: string }
  | { kind: "git-refs" }
  | { kind: "git-fetch"; branch: string }
  | {
      kind: "git-push";
      branch: string;
      old: string | null;
      commit: string;
      pack: string;
      reason?: string;
    }
  | { kind: "git-view"; branch: string; commit: string; base?: string };
export interface WorkerFixture {
  gitProxy?: string;
  gitCa?: string;
}
export interface WorkerStart {
  unit: string;
  tools: WorkerTools;
  launch: WorkerLaunch;
  budget: WorkerBudget;
  job: WorkerJob;
  expected?: WorkerIdentity;
  pinnedRepositories: Record<string, string>;
  fixture?: WorkerFixture;
}
export interface WorkerProof {
  unit: string;
  limits: WorkerReadback;
  identity: WorkerIdentity;
}
export const workerFrameLimit = 16 * 1024 * 1024;
export function validateWorkerJob(value: unknown): asserts value is WorkerJob {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid GitHub worker request");
  const job = value as Record<string, unknown>;
  const allowed: Record<string, readonly string[]> = {
    identity: ["kind"],
    gh: ["kind", "argv", "repository", "reason"],
    "git-refs": ["kind"],
    "git-fetch": ["kind", "branch"],
    "git-push": ["kind", "branch", "old", "commit", "pack", "reason"],
    "git-view": ["kind", "branch", "commit", "base"],
  };
  if (
    typeof job.kind !== "string" ||
    !Object.hasOwn(allowed, job.kind) ||
    Object.keys(job).some((key) => !allowed[job.kind as string]!.includes(key))
  )
    throw Error("Unsupported GitHub worker request");
  if (
    job.reason !== undefined &&
    (typeof job.reason !== "string" || job.reason.length > 512)
  )
    throw Error("Invalid request reason");
  if (job.kind === "gh") {
    const operation = parseGh(job.argv as string[]);
    if (job.repository !== undefined) {
      const target = repository(job.repository as string);
      if (operation.repository && operation.repository !== target)
        throw Error("Conflicting repository identity");
    }
    return;
  }
  if (job.kind === "identity" || job.kind === "git-refs") return;
  branch(job.branch as string);
  if (job.kind === "git-push" || job.kind === "git-view")
    oid(job.commit as string);
  if (job.kind === "git-view" && job.base !== undefined)
    oid(job.base as string);
  if (job.kind === "git-push") {
    if (job.old !== null) oid(job.old as string);
    if (
      typeof job.pack !== "string" ||
      job.pack.length > 11184812 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(job.pack)
    )
      throw Error("Invalid bounded Git pack");
    const pack = Buffer.from(job.pack, "base64");
    if (
      pack.length > 8 * 1024 * 1024 ||
      pack.length < 12 ||
      pack.subarray(0, 4).toString() !== "PACK"
    )
      throw Error("Invalid bounded Git pack");
  }
}
