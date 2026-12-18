import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Persistence } from "./capabilities";

/** `home`, config path, root and matched project MUST come from the trusted launch snapshot. */
export function tomlPersistence(options: {
  python: string;
  home: string;
  configPath: string;
  root: string;
  project: string | null;
}): Persistence {
  if (!options.python.startsWith("/"))
    throw Error("Absolute trusted Python required");
  const execute = (message: object) => {
    const result = spawnSync(
      options.python,
      ["-I", "-B", fileURLToPath(new URL("./persistence.py", import.meta.url))],
      {
        input: JSON.stringify({ ...options, ...message }),
        env: {},
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 65536,
      },
    );
    if (result.error || result.status !== 0)
      throw Error("Trusted config transaction unavailable");
    const response = JSON.parse(result.stdout);
    if (!response.ok) throw Error("Trusted config transaction unavailable");
    return response.result;
  };
  return {
    async preview() {
      return execute({ op: "preview" });
    },
    async commit(preview, grant) {
      execute({ op: "commit", preview, grant });
    },
    async revoke(preview, id) {
      execute({ op: "revoke", preview, id });
    },
  };
}
