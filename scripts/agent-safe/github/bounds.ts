import fs from "node:fs";
import path from "node:path";
export interface WorkerBudget {
  cpuPercent: number;
  memoryBytes: number;
  tasks: number;
}
export const maximumWorkerBudget: Readonly<WorkerBudget> = Object.freeze({
  cpuPercent: 200,
  memoryBytes: 4 * 1024 ** 3,
  tasks: 256,
});
export function workerBudget(value: Partial<WorkerBudget> = {}): WorkerBudget {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !Object.hasOwn(maximumWorkerBudget, key))
  )
    throw Error("Unknown GitHub worker budget");
  const result = { ...maximumWorkerBudget, ...value };
  for (const key of ["cpuPercent", "memoryBytes", "tasks"] as const)
    if (
      !Number.isSafeInteger(result[key]) ||
      result[key] < 1 ||
      result[key] > maximumWorkerBudget[key]
    )
      throw Error(
        "GitHub worker budget must be positive and cannot exceed hard maximum",
      );
  return result;
}
export interface WorkerReadback {
  cgroup: string;
  cpu: string;
  memory: string;
  swap: string;
  tasks: string;
}
export function verifyWorkerReadback(
  actual: WorkerReadback,
  expected: WorkerBudget,
): void {
  const budget = workerBudget(expected);
  const bounded = (value: string, ceiling: number) =>
    /^[1-9][0-9]*$/.test(value) && Number(value) <= ceiling;
  const [quota, period] = actual.cpu.split(" ");
  if (
    !bounded(actual.memory, budget.memoryBytes) ||
    !bounded(actual.tasks, budget.tasks) ||
    actual.swap !== "0" ||
    !quota ||
    !period ||
    !/^[1-9][0-9]*$/.test(quota) ||
    !/^[1-9][0-9]*$/.test(period) ||
    !Number.isSafeInteger(Number(quota)) ||
    !Number.isSafeInteger(Number(period)) ||
    Number(quota) / Number(period) > budget.cpuPercent / 100
  )
    throw Error("Host worker cgroup budget unverified");
}
// Verifies the running worker before credentials/target work; service placement is host-only.
export function assertHostWorkerBounds(
  expected: WorkerBudget = maximumWorkerBudget,
): WorkerReadback {
  if (process.platform !== "linux")
    throw Error("Linux bounded Git host worker required");
  const membership = fs
    .readFileSync("/proc/self/cgroup", "utf8")
    .trim()
    .split("\n")
    .find((line) => line.startsWith("0::"))
    ?.slice(3);
  if (
    !membership ||
    !membership.startsWith("/") ||
    membership.split("/").includes("..")
  )
    throw Error("Cannot verify host worker cgroup");
  const root = path.join("/sys/fs/cgroup", membership);
  const read = (name: string) =>
    fs.readFileSync(path.join(root, name), "utf8").trim();
  const actual = {
    cgroup: membership,
    cpu: read("cpu.max"),
    memory: read("memory.max"),
    swap: read("memory.swap.max"),
    tasks: read("pids.max"),
  };
  verifyWorkerReadback(actual, expected);
  return actual;
}
