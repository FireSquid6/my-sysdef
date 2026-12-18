import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { assertHostWorkerBounds, workerBudget } from "./bounds";
import { repository } from "./parser";
import { repositoryId } from "./identity";
import type {
  ApprovalAuthority,
  ApprovalRequest,
  GithubBroker,
} from "./broker";
import type { ScopedGit } from "./git";
import {
  validateWorkerJob,
  workerFrameLimit,
  type WorkerIdentity,
  type WorkerStart,
} from "./worker-protocol";
export interface WorkerComponents {
  identity: WorkerIdentity;
  broker: Pick<GithubBroker, "run">;
  git: Pick<ScopedGit, "refs" | "fetch" | "push" | "view">;
}
export type WorkerFactory = (
  start: WorkerStart,
  authority: ApprovalAuthority,
  pin: (identity: {
    repository: string;
    repositoryId: string;
  }) => Promise<void>,
) => Promise<WorkerComponents>;
export async function runWorker(factory: WorkerFactory): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const abort = new AbortController();
  const approvals = new Map<string, (allowed: boolean) => void>();
  const send = async (value: unknown) => {
    const line = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(line) > workerFrameLimit)
      throw Error("Worker response limit");
    await new Promise<void>((resolve, reject) =>
      process.stdout.write(line, (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  };
  const cancel = () => {
    abort.abort();
    for (const resolve of approvals.values()) resolve(false);
    approvals.clear();
  };
  process.stdin.on("end", cancel);
  process.stdin.on("error", cancel);
  let operation: Promise<void> | undefined;
  const authority: ApprovalAuthority = {
    async authorize(request: ApprovalRequest) {
      if (abort.signal.aborted || approvals.size) return false;
      const id = randomUUID();
      const decision = new Promise<boolean>((resolve) =>
        approvals.set(id, resolve),
      );
      try {
        await send({ type: "approval", id, request });
        return await decision;
      } finally {
        approvals.delete(id);
      }
    },
    async list() {
      throw Error("Host approval control unavailable inside worker");
    },
    async revoke() {
      throw Error("Host approval control unavailable inside worker");
    },
  };
  async function execute(start: WorkerStart) {
    let stage = "resources";
    try {
      const limits = assertHostWorkerBounds(workerBudget(start.budget));
      if (
        !/^agent-safe-github-[a-f0-9-]+\.service$/.test(start.unit) ||
        !limits.cgroup.endsWith(`/${start.unit}`)
      )
        throw Error("Wrong host worker unit");
      stage = "request";
      validateWorkerJob(start.job);
      if (
        !start.launch.policy.enabled ||
        !start.launch.session ||
        start.launch.session.length > 256
      )
        throw Error("GitHub disabled/invalid launch");
      stage = "authentication";
      const components = await factory(start, authority, (pin) =>
        send({ type: "repository", ...pin }),
      );
      const identity = components.identity;
      if (
        identity.repository !== repository(start.launch.workspace) ||
        !identity.account ||
        (start.expected &&
          (identity.repository !== start.expected.repository ||
            identity.repositoryId !== start.expected.repositoryId ||
            identity.account !== start.expected.account))
      )
        throw Error("Launch identity changed");
      repositoryId(identity.repositoryId);
      await send({
        type: "ready",
        identity,
        limits: assertHostWorkerBounds(start.budget),
      });
      stage = "operation";
      const job = start.job;
      let result: unknown;
      if (job.kind === "identity") result = identity;
      else if (job.kind === "gh")
        result = await components.broker.run(
          job.argv,
          job.repository,
          job.reason,
          abort.signal,
        );
      else if (job.kind === "git-refs")
        result = await components.git.refs(abort.signal);
      else if (job.kind === "git-fetch") {
        const fetched = await components.git.fetch(job.branch, abort.signal);
        result = {
          commit: fetched.commit,
          pack: Buffer.from(fetched.pack).toString("base64"),
        };
      } else if (job.kind === "git-push") {
        await components.git.push(
          {
            branch: job.branch,
            old: job.old,
            commit: job.commit,
            pack: Buffer.from(job.pack, "base64"),
            reason: job.reason,
          },
          abort.signal,
        );
        result = { ok: true };
      } else
        result = {
          text: await components.git.view(
            { branch: job.branch, commit: job.commit, base: job.base },
            abort.signal,
          ),
        };
      await send({ type: "result", ok: true, result });
    } catch {
      await send({ type: "result", ok: false, stage });
      process.exitCode = 1;
    } finally {
      cancel();
      input.close();
      process.stdin.pause();
    }
  }
  try {
    let frames = 0;
    for await (const line of input) {
      if (++frames > 8 || Buffer.byteLength(line) > workerFrameLimit)
        throw Error("Worker request limit");
      const value = JSON.parse(line);
      if (!operation) {
        if (value.type !== "start" || !value.start)
          throw Error("Missing worker start");
        operation = execute(value.start as WorkerStart);
      } else {
        if (
          value.type !== "decision" ||
          typeof value.id !== "string" ||
          typeof value.approved !== "boolean"
        )
          throw Error("Worker is request-only");
        const resolve = approvals.get(value.id);
        if (!resolve) throw Error("Unknown/replayed decision");
        approvals.delete(value.id);
        resolve(value.approved);
      }
    }
    cancel();
    await operation;
  } catch {
    cancel();
    process.exitCode = 1;
  } finally {
    input.close();
  }
}
