// Fixed offline resource/IPC fixture; never selected by createBoundedGithubService().
import { GithubBroker, type HostTransport } from "../broker";
import { fixtureGhTransport } from "../gh";
import { fixtureHttpsGit } from "../git";
import { runWorker } from "../worker-main";
import { repository } from "../parser";
const descendants: Bun.Subprocess[] = [];
await runWorker(async (start, authority, pin) => {
  // An explicit readiness handshake proves setsid completed; cleanup must kill beyond the main process group.
  const descendant = Bun.spawn(
    [
      start.tools.python,
      "-I",
      "-S",
      "-c",
      "import os,signal; os.setsid(); print('detached',flush=True); signal.pause()",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  descendants.push(descendant);
  const ready = await descendant.stdout.getReader().read();
  if (new TextDecoder().decode(ready.value).trim() !== "detached")
    throw Error("Detached fixture descendant failed");
  const repo = repository(start.launch.workspace),
    [owner, name] = repo.split("/");
  const identity = {
    repository: repo,
    repositoryId: "REPO_1",
    account: "alice",
  };
  const host = fixtureGhTransport(
    {
      gh: start.tools.gh,
      git: start.tools.git,
      python: start.tools.python,
      account: "alice",
      tls: start.launch.tls,
      credential: async () => ({
        account: "alice",
        username: "alice",
        password: "fixture-not-a-real-token",
      }),
    },
    async (request) => {
      if (request.path === "/user") return Response.json({ login: "alice" });
      if (request.path === `/repos/${repo}`)
        return Response.json({
          full_name: repo,
          node_id: "REPO_1",
          private: false,
          default_branch: "trunk",
        });
      if (request.path === `/repos/${repo}/readme`)
        return Response.json({
          content: Buffer.from("bounded worker fixture").toString("base64"),
          encoding: "base64",
        });
      if (request.path === "/graphql") {
        const body = JSON.parse(Buffer.from(request.body).toString());
        if (/mutation/.test(body.query))
          return Response.json({
            data: {
              addComment: {
                commentEdge: {
                  node: {
                    url: `https://github.com/${repo}/issues/1#issuecomment-2`,
                  },
                },
              },
            },
          });
        return Response.json({
          data: {
            repository: {
              id: "REPO_1",
              name,
              nameWithOwner: repo,
              owner: { login: owner },
              url: `https://github.com/${repo}`,
              description: "bounded worker fixture",
              visibility: "PUBLIC",
              isPrivate: false,
              hasIssuesEnabled: true,
              defaultBranchRef: { name: "trunk" },
              issue: {
                id: "ISSUE_1",
                number: 1,
                title: "fixture",
                state: "OPEN",
                url: `https://github.com/${repo}/issues/1`,
                repository: {
                  id: "REPO_1",
                  isPrivate: false,
                  name,
                  owner: { login: owner },
                },
              },
            },
          },
        });
      }
      return Response.json(
        { message: "Unsupported offline fixture route" },
        { status: 404 },
      );
    },
  );
  const transport: HostTransport = {
    async metadata(...args) {
      const value = await host.metadata(...args);
      await pin({
        repository: value.repository,
        repositoryId: value.repositoryId,
      });
      return value;
    },
    execute: (argv, id, signal) => host.execute(argv, id, signal),
  };
  const unsupported = async (): Promise<never> => {
    throw Error(
      "Resource fixture does not implement Git transfer; separate native transfer fixtures do",
    );
  };
  const git =
    start.fixture?.gitProxy && start.fixture.gitCa
      ? fixtureHttpsGit(
          {
            git: start.tools.git,
            python: start.tools.python,
            workspace: repo,
            repositoryId: "REPO_1",
            account: "alice",
            session: start.launch.session,
            policy: start.launch.policy,
            approvals: authority,
            credential: async () => {
              throw Error("Offline fixture cannot read host credentials");
            },
          },
          start.fixture.gitProxy,
          start.fixture.gitCa,
        )
      : {
          refs: unsupported,
          fetch: unsupported,
          push: unsupported,
          view: unsupported,
        };
  return {
    identity,
    broker: new GithubBroker(
      start.launch.session,
      repo,
      "alice",
      start.launch.policy,
      transport,
      authority,
      "REPO_1",
      start.pinnedRepositories,
    ),
    git,
  };
});
