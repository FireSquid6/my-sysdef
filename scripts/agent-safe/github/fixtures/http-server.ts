// Test-only smart Git HTTPS server. No live upstream or generic proxy exists here.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startGithubTls } from "../tls";
const [git, root, key, cert, initialMode = "normal"] = process.argv.slice(2);
let mode = initialMode;
process.stdin.on("data", (data) => {
  const command = data.toString().trim();
  if (command === "hold") {
    mode = "hold";
    process.stdout.write("holding\n");
  }
});
if (
  !git ||
  !root ||
  !key ||
  !cert ||
  !path.isAbsolute(git) ||
  !path.isAbsolute(root)
)
  throw Error("Fixture arguments required");
const server = await startGithubTls({
  key: fs.readFileSync(key, "utf8"),
  cert: fs.readFileSync(cert, "utf8"),
  authority: "github.com",
  validate(request) {
    const url = new URL(request.path, "https://github.com");
    if (
      url.origin !== "https://github.com" ||
      ![
        "/owner/repo.git/info/refs",
        "/owner/repo.git/git-upload-pack",
        "/owner/repo.git/git-receive-pack",
      ].includes(url.pathname)
    )
      throw Error("Fixture Git scope denied");
    if (
      url.pathname.endsWith("info/refs")
        ? request.method !== "GET"
        : request.method !== "POST"
    )
      throw Error("Fixture Git method denied");
  },
  async upstream(request) {
    if (mode === "hold") {
      process.stdout.write("request\n");
      await new Promise<void>((resolve) => {
        if (request.signal.aborted) resolve();
        else
          request.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
      });
      if (request.signal.aborted) throw Error("Fixture request cancelled");
    }
    if (mode === "redirect")
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/repo.git" },
      });
    const url = new URL(request.path, "https://github.com");
    const result = spawnSync(git, ["http-backend"], {
      input: request.body,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10000,
      env: {
        PATH: path.dirname(git),
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "fixture",
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname.replace("/owner/repo.git/", "/remote.git/"),
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: url.pathname.endsWith("git-upload-pack")
          ? "application/x-git-upload-pack-request"
          : "application/x-git-receive-pack-request",
        CONTENT_LENGTH: String(request.body.length),
      },
    });
    if (result.error || result.status !== 0)
      return new Response(null, { status: 500 });
    const split = result.stdout.indexOf("\r\n\r\n");
    if (split < 0) return new Response(null, { status: 500 });
    const headers = new Headers();
    let status = 200;
    for (const line of result.stdout
      .subarray(0, split)
      .toString()
      .split("\r\n")) {
      const separator = line.indexOf(":");
      const name = line.slice(0, separator),
        value = line.slice(separator + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
      else headers.append(name, value);
    }
    return new Response(new Uint8Array(result.stdout.subarray(split + 4)), {
      status,
      headers,
    });
  },
});
process.stdout.write(`${server.port}\n`);
process.on("SIGTERM", async () => {
  await server.close();
  process.exit(0);
});
