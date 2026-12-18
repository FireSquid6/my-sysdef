import { GithubBroker, type HostTransport } from "./broker";
import { GhTransport } from "./gh";
import { ScopedGit } from "./git";
import { ghCredential } from "./credentials";
import { repository } from "./parser";
import { repositoryId } from "./identity";
import { assertImmutableGithubCode } from "./trusted";
import { runWorker } from "./worker-main";
await runWorker(async (start, authority, pin) => {
  assertImmutableGithubCode();
  const expected = start.expected;
  const getCredential = ghCredential({
    gh: start.tools.gh,
    configDirectory: start.launch.ghConfigDirectory,
    cwd: process.cwd(),
    account: expected?.account ?? start.launch.account,
    keyringSocket: start.launch.keyringSocket,
  });
  let identity = expected;
  let credential = getCredential;
  if (!identity) {
    const seed = await getCredential();
    let first = true;
    credential = async () => {
      if (first) {
        first = false;
        return seed;
      }
      return getCredential();
    };
    const discover = new GhTransport({
      gh: start.tools.gh,
      git: start.tools.git,
      python: start.tools.python,
      account: seed.account,
      credential,
      tls: start.launch.tls,
    });
    const metadata = await discover.metadata(
      repository(start.launch.workspace),
    );
    if (
      start.launch.repositoryId &&
      repositoryId(start.launch.repositoryId) !== metadata.repositoryId
    )
      throw Error("Launch repository ID changed");
    identity = {
      account: seed.account,
      repository: metadata.repository,
      repositoryId: metadata.repositoryId,
    };
  }
  const host = new GhTransport({
    gh: start.tools.gh,
    git: start.tools.git,
    python: start.tools.python,
    account: identity.account,
    credential,
    tls: start.launch.tls,
  });
  const transport: HostTransport = {
    async metadata(repo, number, workflow, signal) {
      const metadata = await host.metadata(repo, number, workflow, signal);
      await pin({
        repository: metadata.repository,
        repositoryId: metadata.repositoryId,
      });
      return metadata;
    },
    execute: (argv, id, signal) => host.execute(argv, id, signal),
  };
  return {
    identity,
    broker: new GithubBroker(
      start.launch.session,
      identity.repository,
      identity.account,
      start.launch.policy,
      transport,
      authority,
      identity.repositoryId,
      start.pinnedRepositories,
    ),
    git: new ScopedGit({
      git: start.tools.git,
      python: start.tools.python,
      workspace: identity.repository,
      repositoryId: identity.repositoryId,
      account: identity.account,
      session: start.launch.session,
      policy: start.launch.policy,
      approvals: authority,
      credential,
    }),
  };
});
