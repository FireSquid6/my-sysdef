import { createInterface } from "node:readline";
import { readFile } from "node:fs/promises";
import {
  startBoundedFixtureAuthWorker,
  type AuthWorkerOptions,
  type AuthWorkerTools,
} from "./controller.ts";

const lines = createInterface({ input: process.stdin });
const iterator = lines[Symbol.asyncIterator]();
const first = await iterator.next();
if (first.done || Buffer.byteLength(first.value) > 65536)
  throw new Error("Fixture initialization required");
const spec = JSON.parse(first.value) as {
  options: AuthWorkerOptions;
  tools: AuthWorkerTools;
};
const worker = await startBoundedFixtureAuthWorker(spec.options, spec.tools);
console.log(
  JSON.stringify({
    unit: worker.unit,
    path: worker.ready.effective.path,
    pid: worker.ready.pid,
  }),
);
const command = await iterator.next();
if (!command.done && command.value === "break-channel") {
  const children = (
    await readFile(`/proc/self/task/${process.pid}/children`, "utf8")
  )
    .trim()
    .split(/\s+/);
  if (children.length !== 1 || !/^[0-9]+$/.test(children[0]!))
    throw new Error("Expected own single control child");
  process.kill(Number(children[0]), "SIGKILL");
} else throw new Error("Expected explicit channel fault");
await worker.exited;
lines.close();
