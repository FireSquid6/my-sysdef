// Private controller for the immutable native-source fixture, not a production entrypoint.
import fs from "node:fs";
import path from "node:path";
import { startGithubTls } from "../tls";

export async function startNativeCredentialFixture() {
  const output = path.resolve(import.meta.dir, "../../../..");
  if (!output.startsWith("/nix/store/"))
    throw Error("Immutable native fixture required");
  const base = JSON.parse(
    fs.readFileSync(path.join(output, "share/base-tools.json"), "utf8"),
  );
  const root = `/run/user/${process.getuid!()}/agent-safe-native-fixture`;
  fs.mkdirSync(root, { mode: 0o700 }); // A collision must not reuse or destroy another run.
  const home = path.join(root, "home"),
    config = path.join(home, ".config/gh");
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  const setAccount = (account: "alice" | "bob") =>
    fs.writeFileSync(
      path.join(config, "hosts.yml"),
      `github.com:
    user: ${account}
    oauth_token: fixture-not-a-real-token
    git_protocol: https
    users:
        alice:
            oauth_token: fixture-not-a-real-token
        bob:
            oauth_token: fixture-not-a-real-token
`,
      { mode: 0o600 },
    );
  setAccount("alice");
  let login = "alice",
    credentialLogin: "alice" | "bob" | undefined,
    work = 0,
    users = 0,
    statusUsers = 0,
    credentialUsers = 0,
    hold = false;
  const holding = Promise.withResolvers<void>();
  const tls = {
    key: fs.readFileSync(path.join(output, "share/key.pem"), "utf8"),
    cert: fs.readFileSync(path.join(output, "share/cert.pem"), "utf8"),
    ca: path.join(output, "share/cert.pem"),
  };
  const server = await startGithubTls({
    key: tls.key,
    cert: tls.cert,
    validate(request) {
      if (!(
        (request.method === "GET" &&
          [
            "/",
            "/user",
            "/repos/owner/repo",
            "/repos/owner/repo/readme",
          ].includes(request.path)) ||
        (request.method === "POST" && request.path === "/graphql")
      ))
        throw Error("Non-fixed fixture route");
    },
    async upstream(request) {
      if (request.path === "/user") {
        users++;
        if (hold) {
          holding.resolve();
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          throw Error("Fixture closed");
        }
        const phase = fs
          .readFileSync(path.join(config, "native-command-log"), "utf8")
          .trim()
          .split("\n")
          .at(-1);
        if (phase === "helper") credentialUsers++;
        else if (phase === "status") statusUsers++;
        else throw Error("Unsequenced native identity request");
        return Response.json({
          login: phase === "helper" ? (credentialLogin ?? login) : login,
          id: 1,
        });
      }
      if (request.path === "/") return Response.json({});
      if (request.path === "/repos/owner/repo")
        return Response.json({
          full_name: "owner/repo",
          node_id: "REPO_1",
          private: false,
          default_branch: "trunk",
        });
      work++;
      if (request.path.endsWith("/readme"))
        return Response.json({
          content: Buffer.from("native fixture").toString("base64"),
          encoding: "base64",
        });
      return Response.json({
        data: {
          viewer: { login },
          repository: {
            id: "REPO_1",
            name: "repo",
            nameWithOwner: "owner/repo",
            owner: { login: "owner" },
            url: "https://github.com/owner/repo",
            description: "native fixture",
            visibility: "PUBLIC",
            isPrivate: false,
            defaultBranchRef: { name: "trunk" },
          },
        },
      });
    },
  });
  try {
    fs.writeFileSync(
      path.join(root, "control.json"),
      JSON.stringify({ port: server.port, ca: tls.ca }),
      { mode: 0o600, flag: "wx" },
    );
  } catch (error) {
    await server.close();
    fs.rmSync(root, { recursive: true });
    throw error;
  }
  return {
    home,
    config,
    tls,
    tools: {
      bun: base.bun as string,
      python: base.python as string,
      gh: path.join(output, "bin/gh"),
      git: base.git as string,
      systemctl: base.systemctl as string,
      systemdRun: base.systemdRun as string,
    },
    setAccount,
    setLogin(value: "alice" | "bob") {
      login = value;
    },
    setCredentialLogin(value: "alice" | "bob" | undefined) {
      credentialLogin = value;
    },
    holdIdentity() {
      hold = true;
      return holding.promise;
    },
    counts: () => ({ work, users, statusUsers, credentialUsers }),
    commandLog: () =>
      fs.readFileSync(path.join(config, "native-command-log"), "utf8"),
    async close() {
      await server.close();
      fs.rmSync(root, { recursive: true });
    },
  };
}
