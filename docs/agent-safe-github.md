# Scoped GitHub/Git broker (Linux)

Status: bounded host-worker service, guest `gh`/native Git helpers, **offline
native transport and real transient-unit tests**. This does not declare the parent sandbox/client acceptance
gate complete. No live credentials, authenticated GitHub request, live write,
host configuration edit, commit or push was used for these tests.

## Host integration API

All files below live in `scripts/agent-safe/github/`.

Production entrypoint: **`await createBoundedGithubService(options)` from
`service.ts`**, not a raw `ScopedGit` in the prompt/UI process. Options:

```text
{
  tools: { bun, python, gh, git, systemdRun, systemctl }, // pinned host tools
  launch: {
    session, workspace, policy, ghConfigDirectory,
    tls: { key, cert, ca }, // private host-only material; SAN api.github.com
    account?, repositoryId?, keyringSocket?,
  },
  authority(identity) { return sharedHostAuthority(identity.account); },
  budget?: { cpuPercent, memoryBytes, tasks },
  signal?,
}
```

The initial bounded unit discovers and verifies `{repository,repositoryId,account}`
using the existing host sign-in; `authority(identity)` is called once afterward.
Bind it to the original canonical root/session/client and shared host UI, never
an agent-supplied identity. Optional expected account/node ID pin resumed launches.
The service returns `identity`, `budget`, `lastProof()`, async `broker`/`git`
methods, `handle(dto,signal?)`, `handleJson(bytes,signal?)`, and `close()`.
The request handlers enforce session, workspace Git identity, DTO keys and byte
bounds; no identity/approval/decision/list/revoke/exec endpoint exists. Trusted
host code alone may call broker approval list/revoke methods. Close or abort kills
and awaits the entire owned unit, including detached descendants, before cleanup.
Keep the parent production gate closed until the actual namespace/client pipe
composition has been verified; service fixture acceptance alone is insufficient.

- `parser.ts`: `parseGh(argv)` produces a structured `Operation`;
  `ghArgv(operation, repository, mergeHead?)` compiles new explicit arguments.
  Only broker-created operations reach compilation; the real host transport
  reparses compiled arguments too. `repo view` takes an explicit positional repo
  (real gh does **not** support `repo view --repo`). Other commands use `--repo`.
- `broker.ts`: `new GithubBroker(session, workspace, account, policy, host,
authority, workspaceRepositoryId, pinnedRepositories?)`; `run(argv, requestedRepository?, reason?, signal?)`, `listApprovals()`,
  `revokeApproval(id)`. Repository/account/session are trusted launch identity,
  not values selected by an agent or subsequent Git configuration changes.
- `Policy = {enabled, groups, extraProtectedBranches}`. `groups` maps the existing
  resolved TOML operation-group keys to `allow|ask|deny`; copy the **effective
  global/project snapshot** from `resolvePolicy().github`, and map
  `extra_protected_branches` to `extraProtectedBranches`. Constructors validate
  and copy the policy. Never reload TOML to silently broaden a running session.
- `gh.ts`: `new GhTransport({gh,git,python,account,credential,tls})` implements
  `HostTransport.metadata(repo, prNumber?, inspectWorkflow?, signal?)` and
  `execute(compiledArgv,expectedMetadata,signal?)`. Use the pinned host tools, not sandbox binaries or PATH
  lookups. `tls={key,cert,ca}` is a **private host-service** certificate/key and
  absolute CA file trusted only by the private gh process. SAN must cover
  `api.github.com`. It is not installed into the host trust store.
- `credentials.ts`: `ghCredential({gh,configDirectory,cwd,account})` returns the
  host-only async credential adapter (optional `keyringSocket` below). It verifies
  `gh auth status --active --hostname github.com --json hosts` on every acquisition
  and calls fixed `gh auth git-credential get` for `https/github.com`. The four
  protocol fields (protocol/host/username/password) are validated, and the exact
  returned token is verified against fixed `/user` metadata without redirects,
  closing an account-switch gap between status lookup and credential retrieval. `cwd` is a private
  host worker directory; `configDirectory` is the trusted host gh auth directory.
  Both directory paths must be canonical. Native `hosts.yml` and any `config.yml`
  must be canonical, owned, single-link regular files without group/other write
  permission; project hardlink aliases and dangling symlinks are rejected before
  credential lookup. The adapter never changes host files or their permissions.
  Optional `keyringSocket` is restricted to the owned host account's
  `/run/user/UID/bus`, with owned/private parent metadata checks; only the fixed
  host auth helper receives that bus environment. No bus is mounted or forwarded
  to a sandbox command or general gh worker. Unsupported/unavailable credential
  stores fail closed, never a copied store or broader sandbox mount.
- `git.ts`: `new ScopedGit({git,python,workspace,account,session,policy,approvals,
credential,repositoryId})`. `refs(signal?)` returns `{defaultBranch,refs}` with at most 1024
  branch tips, no tags. `fetch(branch,signal?)` returns `{commit,pack}`;
  `push({branch,old,commit,pack,reason?},signal?)` applies one exact update;
  `view({branch,commit,base?},signal?)`
  returns a reachable commit/patch or two-commit diff. Commit IDs are full SHA-1;
  packs are binary, non-thin, maximum 8 MiB. No URLs, arbitrary refspecs, hooks,
  repository directories, environment, token or generic Git argv are accepted.
- `guest.ts`: guest-only `gh` entrypoint, imports only `parser.ts` and
  `streams.ts`. `requestGh(argv,{port,session})` posts to namespace-loopback
  `/github`, JSON `{session,kind:"gh",argv}`, expecting `{stdout,exitCode}`.
  CLI environment: `AGENT_SAFE_REQUEST_PORT`, `AGENT_SAFE_SESSION`. It rejects
  `GH_REPO`, `GH_HOST`, `GH_CONFIG_DIR`, `GH_TOKEN`, `GITHUB_TOKEN` overrides.
  No host broker/GraphQL/real gh/credential dependency belongs in its closure.
- `git-remote.ts`: guest-only `git-remote-agent-safe REMOTE_NAME OWNER/REPO`
  (also accepts `agent-safe::OWNER/REPO`), importing only parser/stream helpers
  and Node standard libraries. Native Git supplies `GIT_DIR`; launch supplies
  `AGENT_SAFE_GIT_BIN` (exact guest Git), `AGENT_SAFE_REPOSITORY`, request port
  and session. It advertises only fetch/push/list/options, never connect/export
  or a raw tunnel. One push or at most 16 fetch branches per batch; tags,
  force/delete/dry-run/atomic/push-options are unsupported, not passed through.
  Host packs are imported into the **guest** repository; full non-thin packs are
  generated there for pushes. It never sends local repository paths/config/hooks
  or environment to the host.
- `relay.ts`: pure namespace `startGithubRelayFd({session,readFd,writeFd})`
  returns `{port,close}`. It accepts only loopback `POST /github`, validates
  request-only DTO/session syntax, and forwards one outstanding raw JSON line
  on its **separate 12 MiB FIFO lane**. The host still binds the original Git
  workspace, account and policy. `serveGithubChannel(input,write,handle)` returns
  `{closed,close}`; pass `service.handleJson` as its trusted callback. Its reader
  never awaits a job: EOF aborts the callback even while synchronous Git is
  blocked in the independently bounded worker. At most two packets can be
  pending across response ACK/new-request ordering; all writes use <=64 KiB
  chunks. EOF/cancel permanently closes the lane, preventing stale reply reuse.
  Both packet directions cap at 12 MiB with fatal UTF-8 and JSON validation.
  FIFO reads use `Readable.fromWeb(Bun.file(fd).stream())`; writes wrap the
  existing descriptor, not a new socket connection. The validated FD adapter
  requires exactly Bun 1.4.4.

Kernel bootstrap-only variables `AGENT_SAFE_GITHUB_READ_FD` and
`AGENT_SAFE_GITHUB_WRITE_FD` select that distinct pair, never the 16 KiB filesystem
request lane or model lane. The trusted bootstrap consumes them and closes/strips
**all six inherited broker FDs** before the native client starts. Native helpers
receive only port/session/repository/selected Git metadata. Their installed
wrappers must clear all six proxy variables plus Bun/Node loader options **before
Bun startup**; changing environment after Bun imports does not clear cached
proxy/config behavior. Preserve the native client's model-proxy environment.

The implemented service request router binds the original session/repo/account,
bounds request sizes/rate, decodes at most 8 MiB of Git pack, and exposes only fixed
methods. Git helper requests carry `{session,repository,kind,...}`: require the
repository to equal the trusted launch workspace (cross-repo Git is unsupported).
`git-refs` returns `{defaultBranch,refs}`; `git-fetch {branch}` returns
`{commit,pack:base64}`; `git-push {branch,old,commit,pack:base64}` must return
`{ok:true}` only after success. Base64 caps at 11,184,812 chars; request framing
needs at most 12 MiB. Optional `git-view {branch,commit,base?}` is library-only.
Never expose approval decisions, credentials, transport factories, fixture
adapters, raw HTTP or raw host execution on that route.

Native Git helper operation is proved with real Git in an offline loopback
request fixture. Parent still owns installation into each client namespace,
typed namespace-to-service wiring, and a **private synthetic Git config** mapping only
`https://github.com/OWNER/REPO.git` to `agent-safe::OWNER/REPO` with `insteadOf`.
The fixture exercises exactly that familiar HTTPS-origin push/fetch path, but is
not a three-client isolation test. Ordinary sandbox Git must retain denied direct
networking and no host credential helper/SSH agent. Never edit host Git config.

### Shared approvals, not a second authority

`ApprovalAuthority` structurally matches
`approvals/capabilities.ts:createCapabilityAuthority(...).authority`. Construct
that authority with the original canonical launch root, exact account/session,
and resolved snapshot `directoryGrants`; use its separate **host-only** prompt/
decision capability. Inject `approvals/persistence.ts:tomlPersistence(...)` for
trusted-config transactions. This module writes no approval/config database.

Requests include exact structured operation/repo/account identity, `group`,
`capability`, offered `durations`, and bounded untrusted reason. Once/session
approvals bind exact operations. Directory capabilities are `read`,
`workspace_branch_push`, `issues`, `pull_requests`, `actions_view`, always for
one exact canonical root and owner/repo. `other_repo_write` is a policy gate,
never a broad persisted capability. Workflow changes offer once/session only.
Protected/default branch changes and PR merge offer **once only**, with no
persistable capability. Directory list/revoke delegate to the same authority.
Approval payloads over 8 KiB are explicitly unsupported; reasons cap at 512 chars.
Pass a trusted request-channel `AbortSignal` to all broker methods. Pending
shared-authority requests are denied on abort; the broker rechecks cancellation
before execution and native gh is killed on abort. The bounded service
controller kills a synchronous Git worker's entire unit on channel failure.
Cancellation cannot undo an already completed remote update or a directory TOML
transaction that crossed its explicitly host-approved atomic commit boundary.

## Familiar gh surface

Numeric issue/PR/run targets are mandatory; no URL or branch-name target guessing.
Short flags and `--flag=value` are deliberately unsupported.

| Command                                   | Allowed options                                                                     |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| `repo view [OWNER/REPO]`                  | no flags; explicit repo is independently policy-checked                             |
| `issue list`                              | `--state --limit --label --assignee`                                                |
| `issue view N`                            | `--comments`                                                                        |
| `issue create`                            | required `--title --body`; optional `--label --assignee`                            |
| `issue edit N`                            | `--title --body --add-label --remove-label --add-assignee --remove-assignee`        |
| `issue comment N`                         | required literal `--body`                                                           |
| `issue label N` / `issue assign N`        | `--add --remove` (compile to real `issue edit`)                                     |
| `issue close N` / `issue reopen N`        | close: `--reason --comment`; reopen: none                                           |
| `pr list`                                 | `--state --limit --base --head --author`                                            |
| `pr view N` / `pr diff N` / `pr checks N` | respectively `--comments` / `--patch` / none                                        |
| `pr create`                               | required `--title --body --head --base`; optional `--draft`                         |
| `pr edit N`                               | `--title --body --base --add-label --remove-label --add-reviewer --remove-reviewer` |
| `pr comment N` / `pr reviewer N`          | literal `--body` / `--add --remove`                                                 |
| `pr ready N`                              | `--undo` converts back to draft                                                     |
| `pr merge N`                              | exactly one of `--merge --squash --rebase`; one-shot approval                       |
| `run list`                                | `--limit --branch --status --workflow`                                              |
| `run view N` / `run log N`                | view: `--log --log-failed`; log compiles to `run view --log`                        |
| `run watch N`                             | `--exit-status`, bounded observation window                                         |

Limits are 1–100. No `--search` (cross-repository query smuggling), raw `api`,
auth/admin/alias/extension commands, web/editor/template/body-file/stdin-file,
body `-`, custom host, environment forwarding or raw argument pass-through.
Unlisted commands/flags remain unsupported. Commit/diff views use `ScopedGit.view`
instead of inventing nonexistent real-gh commit commands.

## Policy and transfer enforcement

- Public cross-repo reads use `public_read` only after authenticated metadata
  verifies visibility/canonical repo and immutable GitHub repository node ID. Private other-repo reads and cross-repo
  writes ask even if their group says allow; deny remains deny. Workspace reads
  use the explicitly configured `workspace_read` group. Active authenticated
  account and canonical repository are rechecked, never inferred from `GH_REPO`.
- PR head and base repositories must both match the selected canonical repo.
  Fork PRs are explicitly unsupported rather than ambiguously approved. Explicit
  same-repo PR creation cannot fork/push; the proxy prunes gh's unneeded
  `parent`/`forks` discovery query fields for that operation.
- Real gh runs in an empty private cwd/config/home with no repository-local
  discovery, no inherited auth/debug/proxy/alias/editor configuration, no stdin,
  fixed `GH_HOST`, and an ephemeral host-only token. Its TLS proxy terminates
  CONNECT, allows only `api.github.com:443`, and forwards validated per-operation
  requests, never a raw tunnel. GraphQL is parsed using pinned `graphql@16.12.0`:
  roots, repo variables, numeric subjects, traversals, mutations, discovered
  opaque IDs, mutation literals and merge head are checked. The proxy injects
  `id`/`isPrivate` into Repository projections, verifies actual returned identity
  and visibility before learning subject IDs, then removes only injected fields
  so real gh's strict decoder sees exactly its original selection (including
  fragment-selected fields). Metadata is rechecked before every actual gh API
  request. A same-name replacement repository cannot supply mutation IDs. REST paths and
  discovered workflow/job IDs are explicitly scoped. Other routes fail closed.
- Redirect responses are rejected **before** gh can follow them. Exception:
  authenticated exact run/job log requests may resolve one signed HTTPS storage
  URL on the enumerated GitHub Actions/Azure storage hosts. The broker downloads
  it internally, strips Authorization, disallows another redirect, and returns
  bounded bytes; the signed URL is not handed to gh/sandbox. Unknown storage
  hosts fail with no generic download fallback.
- Git transfers use only `https://github.com/OWNER/REPO.git`, HTTPS-only protocol,
  verified TLS, no redirect/proxy from agent config, no credential helpers or
  system/global Git config. Fresh private bare quarantines consume packs, never
  an agent repository. `index-pack --strict`, commit type checks and independent
  ancestry proof precede updates. Source hooks/config cannot execute host-side.
- Routine feature fast-forwards, including other-created branches, are allowed
  by the configured group. No API for force, delete, tag or arbitrary refspec.
  The internal force-with-lease flag is **compare-and-swap only after a separate
  fast-forward proof**; a non-FF request is rejected before any push.
- Every update obtains live remote HEAD symref/default tip. Missing/unknown
  default refuses all Git ref writes; ordinary issue/read operations in empty
  repositories remain available. Actual default name and extra protected branches
  require exact repo/ref/prior/new/default-snapshot once-only approval. Account,
  default identity and branch tip are rechecked before execution; credentials
  are reacquired after approval. No cached/stale default is accepted.
- Every introduced commit is inspected (maximum 256), including intermediate
  workflow changes that disappear from the final tree. Workflow changes always
  ask unless denied. PR merges inspect up to 99 changed files for workflows,
  bind exact PR/head/base/default metadata, recheck it, and pass real gh
  `--match-head-commit`; never admin, auto-merge, delete-branch or bypass.
  GitHub offers no atomic default-metadata/base-tip lock across a concurrent
  repository-admin change; recheck-before-execute is the supported guarantee,
  not a claim of server-side base-tip CAS. Use GitHub branch protections too.
  Beyond the discovered default, keep protected names in
  `extra_protected_branches`; automatic GitHub protection/ruleset discovery is
  not implemented.
- A GitHub denial after approval is terminal; no privilege escalation or retry
  with a broader command. gh nonzero (including failed/pending checks) is
  currently returned as an operation-failed error, not mistaken for success.

### Independent worker bounds

`service.ts` owns a fixed transient user systemd service **per typed job**, one
at a time, maximum 256 units per session, with independently enforced CPU <=200%,
memory <=4 GiB, zero swap and tasks <=256; callers may tighten those limits.
The fixed `host-bootstrap.py`, run with pinned Python `-I -S`, calls the existing
Linux `cgroups.verify_effective` against actual kernel state **before Bun starts
or reads job JSON/credentials**. Bun verifies the same readback again before the
fixed worker factory runs. No caller-supplied command/environment/script exists.
A private owned tmpfs cwd and minimal environment avoid project config/module
shadowing. Bun disables env/config discovery, auto-install and macros and uses
an immutable empty tsconfig. Production code and tools must resolve inside
`/nix/store/`; preserve the unbundled github tree, graphql dependency, and sibling
`linux/cgroups.py`/`isolation.py` in the host package.

The isolated Python supervisor owns the stdin lease independently of a blocked
synchronous Git event loop; lease EOF kills its process group. The service
controller also stops/kills the **whole cgroup**, including `setsid` descendants,
on cancel, channel failure, job completion or close. Hard unit lifetime is 180
seconds with bounded termination; worker RPC frames cap at 16 MiB and guest DTOs
at 12 MiB. Approval events are independently correlated to the root typed request,
original identity, exact operation/node ID, capability and allowed durations
before reaching the shared authority. No approval state is duplicated here.

Subprocesses additionally use fixed `limits.py` via trusted Python `-I -S`:
32 MiB per file, 64 descriptors, core dumps off. Thus fetched Git packs cannot
fill disk before export limits apply. Never instantiate low-level Git directly
in the host UI or start unbounded worker copies outside this controller.

Git subprocesses cap output at 16 MiB, 30 seconds each, 60-second job budget;
pack input/export caps at 8 MiB. gh caps aggregate stdout/stderr at 16 MiB and
30 seconds; broker output caps at 4 MiB. The TLS relay caps requests at 256 KiB,
responses at 16 MiB, total requests at 256, sockets at 8 and active requests at 4.
`watch` must be explicitly rerun after its bounded window. Secrets are absent
from argv, errors and returned diagnostics; gh output is redacted for its exact
host credential. Low-level fixture-only factories may bypass cgroup checks solely for local
transport tests. **`fixtureBoundedGithubService` never bypasses resource checks**:
it changes only fixed fake-auth/upstream adapters and still uses actual units,
kernel readback and whole-unit cleanup. No fixture selector is guest input.

## Pinned-source audit and verified evidence

Official sources inspected: [gh v2.93.0](https://github.com/cli/cli/tree/v2.93.0),
`api/http_client.go` (`AddAuthTokenHeader`), `api/queries_issue.go`,
`api/queries_pr.go`, PR finder/merge/create, Actions run/view/log code,
`internal/featuredetection/feature_detection.go`, auth status/git-credential;
[go-gh v2.13.0](https://github.com/cli/go-gh/blob/v2.13.0/pkg/api/http_client.go)
(the dependency pinned by gh's `go.mod`). go-gh uses Go `http.DefaultTransport`
and an `http.Client` without `CheckRedirect`; CLI auth middleware suppresses
reattaching credentials across a host-changing redirect but permits same-host
redirects. That is insufficient repository scoping: the terminating proxy is
required, not just fixed `GH_HOST` or a trusted argv parser.

A concrete runtime incompatibility was verified: Bun 1.3.3's Node TLSSocket
server hangs Go gh's handshake; the identical code works with Bun 1.4.4. The
relay explicitly refuses older Bun. Parent packaging must pin >=1.4.4.

Reproduce (offline fixture auth only; real user systemd/cgroup-v2 and private
`/run/user/UID` tmpfs required for the service test):

```sh
# AGENT_SAFE_GH_BIN / AGENT_SAFE_GIT_BIN override the pinned fixture tool paths.
# APPROVALS_PYTHON overrides the pinned tomlkit-enabled fixture Python.
# AGENT_SAFE_HOST_TOOLS points to packaged host-tools.json for real unit tools.
# OpenSSL is required solely to create private test TLS material.
/nix/store/0gk371kgjyv7s0az07hxjrl8g9k0pf3m-bun-1.4.4/bin/bun \
  test test/agent-safe-github.test.ts --timeout 0
node_modules/.bin/tsc --noEmit --strict --target es2022 --module esnext \
  --moduleResolution bundler --types bun --skipLibCheck \
  scripts/agent-safe/github/*.ts scripts/agent-safe/github/fixtures/*.ts \
  test/agent-safe-github.test.ts
```

The suite separates parser/policy mocks, real local Git pack/ref proof, actual
pinned gh 2.93 HTTPS fixture commands (all routine command families, redirect,
account and write-denial tests), actual pinned Git 2.51.2 HTTPS smart-protocol
fetch/push, real native Git remote-helper HTTPS-origin rewrite/push/fetch with
force/tag/delete/dry-run refusal, and real shared authority/TOML
once/session/directory/list/revoke/cancellation. Credential-helper protocol is
also exercised against the real pinned gh using **fixture-only** auth files.
The real transient-unit fixture verifies effective 100% CPU/1 GiB/swap-zero/256
limits, executes native gh and native Git HTTPS pack/ref operations, approves an
exact once-only default update through the shared host authority, cancels a
pending approval, and cancels **Git blocked in a real HTTPS request** while the
worker event loop is synchronous. Explicit readiness handshakes prove a detached
`setsid` descendant exists; cancellation leaves the whole cgroup empty. These
are actual kernel/child-process proofs, not mocked limit strings or parser tests.
The separate real-FIFO transport test exchanges an 8 MiB response and an 8 MiB
request with a fixed offline Python peer, then verifies HTTP cancellation produces
host EOF and permanently closes the lane. This proves transport volume, **not
validity of that synthetic volume pack** (actual Git object/ref tests are separate).
Host-channel tests cover oversized partial frames, the two-packet queue bound,
64 KiB response chunking and ACK/new-request ordering. The actual unit Git-block
proof now uses **host-channel EOF**, not merely a manually aborted service signal.
TLS fixture CAs are generated in private temporary directories with OpenSSL;
there are no clock sleeps, live writes or assertions on execution speed.

Remaining parent acceptance: package host/guest entrypoints and dependency
artifacts; supply private host TLS and compose the implemented bounded service;
wire the implemented native Git
remote-helper and request-only IPC into each pinned real client; prove
no direct networking/credential/hook bypass through those clients. Runtime host
auth/keyring parity and any opt-in live metadata smoke must be separately
verified. Standalone fixture transport tests are not that integrated acceptance.
