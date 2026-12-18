// Imported only by the immutable private fixture's copy of the production worker.
import fs from "node:fs";
import { assertHostWorkerBounds } from "../bounds";
import { readNativeFixtureControl } from "./native-control";
const settings = JSON.parse(
  fs.readFileSync(new URL("./native-settings.json", import.meta.url), "utf8"),
);
assertHostWorkerBounds({ cpuPercent: 100, memoryBytes: 1024 ** 3, tasks: 256 });
const realFetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
) => {
  assertHostWorkerBounds({
    cpuPercent: 100,
    memoryBytes: 1024 ** 3,
    tasks: 256,
  });
  const url = new URL(
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
  );
  if (
    ++requests > 64 ||
    url.origin !== "https://api.github.com" ||
    url.username ||
    url.password ||
    url.hash ||
    ![
      "/user",
      "/repos/owner/repo",
      "/repos/owner/repo/readme",
      "/graphql",
    ].includes(url.pathname)
  )
    throw Error("Native fixture denies every non-fixed upstream");
  const control = readNativeFixtureControl(settings.ca);
  return realFetch(input, {
    ...init,
    redirect: "manual",
    proxy: `http://127.0.0.1:${control.port}`,
    tls: { ca: fs.readFileSync(settings.ca, "utf8"), rejectUnauthorized: true },
  } as RequestInit);
}) as typeof fetch;
