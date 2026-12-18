# agent-safe: Linux integration in development

**Not a completed Linux release.** The pinned client resolver, namespace/seccomp
boundary and mandatory cgroup readback have independent real tests. The command
surface now dispatches to an immutable packaged runtime, not ambient host tools.
Native auth/session/approvals/GitHub acceptance is collected separately from CLI
unit tests. The Root native worker and GitHub composition proofs below do not by
themselves establish a release; no credential conversion, raw-store sharing or
unconfined fallback is permitted. See [progress](agent-safe-progress.md),
[Linux boundary](agent-safe-linux.md), [packages](agent-safe-packages.md),
[adapters](agent-safe-adapters.md), [auth](agent-safe-auth.md),
[approvals](agent-safe-approvals.md) and [channel contract](agent-safe-channel-contract.md).

macOS/Xcode/Simulator is deferred and cannot launch through this CLI. See the
[native Mac handoff](agent-safe-macos-handoff.md). Herdr integration and optional
port publishing remain out of scope. Do not substitute `scripts/sandbox.sh`.

## Commands

Build from the trusted sysdef configuration checkout with `nix build .#agent-safe`.
From the intended workspace, use the installed CLI or the absolute path to that
trusted build's `result/bin/agent-safe`; **never evaluate the workspace's flake**.

```sh
agent-safe pi --explain
agent-safe claude --profile rust --model claude-sonnet-4-5
agent-safe doctor pi
agent-safe approvals
```

Run launch/doctor from the intended project. Accepted launch options are only `--profile`,
`--project-key`, `--model`, `--explain`. No client flags, arbitrary configuration,
URLs, environment, runtime modules, socket paths or resume IDs are forwarded.
`--model` must be an exact allowlisted model for the trusted client/provider;
it cannot change provider or authentication. Duplicate/unknown options fail.

`--explain` resolves trusted policy and asks only the runtime's **nonsecret**
inspection API for actual artifact/helper pins, package roots/provenance,
mounts, limits, network/auth exceptions and unresolved prerequisites. It creates
no session, GC root, transcript or model call and reads no credential contents.
Roots not yet resolved must be reported as unresolved, never guessed or called
installed. Policy grants alone are not a runnable sandbox.

`doctor [client]` invokes packaged enforcement/auth prerequisite checks without
starting a client, refreshing credentials or making model calls. It may privately
validate the selected native credential schema; it never prints secret values. Executable presence/version
alone is not proof of namespaces, seccomp, delegation, effective cgroup limits,
audited closure or native refresh compatibility. Missing model routes, unsupported
OpenCode auth and failed prerequisites return nonzero; launch cannot dispatch
past a failed preflight. Errors identify the phase and required operator action.
No flags disable enforcement. In particular, Bubblewrap must pass the actual
namespace/private-loopback probe: some Nix builds are rejected by host AppArmor
unprivileged-user-namespace policy despite working `--version`. An explicitly
selected, validated distribution-owned AppArmor-integrated helper may be needed;
do not disable AppArmor, drop network isolation, or use an unconfined fallback.
Doctor should identify the required helper/profile installation for that host.
Direct source invocation can inspect policy for trusted development, but cannot
discover production tools or launch from ambient PATH/env. It is not the packaged
startup boundary: use the Nix wrapper for untrusted workspaces, since a raw Bun
invocation can load preloads before CLI code runs.

Run `approvals` from a **separate host terminal**. The implemented bridge reads
only the OS-account registry at `~/.local/state/agent-safe/control/RANDOM/`:
owned canonical directories (0700), registry file (0600), Unix socket (0600). A random
256-bit per-session capability remains in that private registry and host pipes,
never guest mounts/environment, argv, transcripts, logs or Nix store metadata.
Kernel `SO_PEERCRED` verifies UID and pins the actual connecting PID with pidfd;
no PID supplied over the wire is trusted. Capability+session+sequence and a
single-use connection/request-bound preview token protect decisions from
forgery, cross-session use and replay. See [the identity contract](agent-safe-host-approval-contract.md).
Unrestricted same-user host programs are outside the threat model; sandbox code
has neither the capability, pathname-socket access nor inherited approval FDs.

The UI shares one typed host surface for file/GitHub list, preview and decision,
and capability grant-list/revoke. Exact target/action, client/session/project,
mode, duration, reason and disclosure/write warning are escaped for the terminal.
Enter, Ctrl-C, EOF, unsupported duration, expiry or channel failure denies.
File session grants are listed as **not individually revocable**: stop the whole
session to end file access; deleting metadata cannot revoke a mounted grant.
GitHub capability grants can be listed/revoked through their authority. No raw
host commands, paths-to-open, `gh`, credentials or approval decisions are exposed
on the guest request relay. Closing the session removes its registry/capability;
stale/unsafe sockets or files fail closed. Historical transcripts do not register
an active authority.

## Trusted configuration and routes

Only the OS account's `~/.config/agent-safe/config.toml` is read. `$HOME`, XDG
variables, project flakes, `.envrc` and repository configuration cannot choose
policy/tool/auth sources. Missing TOML uses built-in file policy; missing model
routes still prevent launch. Unknown fields and malformed settings fail closed.
The file and `.config`/`agent-safe` parents must be user-owned, nonsymlinked and
not group/world-writable. The config must have exactly one hard link, preventing
an existing RW-project alias from changing this trusted input. This is not a scan
for every secret hardlink in ordinary grants. No automatic permission repair or
migration occurs.

Customize [the example](examples/agent-safe/config.toml), also installed under
`share/agent-safe/config.toml.example`. Create the config directory mode 0700 and
file mode 0600; replace registered project roots with actual existing directories.
**Never put keys, tokens or credentials in TOML or Nix store outputs.**

Schema:

- `paths`: `source_root`, `documents`, `documents_mode`, `worktrees_root`,
  `worktrees_mode`. Absolute or `~/...` paths; modes `ro`, `rw`, `off`.
- `defaults`: `profile`, `allowed_profiles`, `allowed_clients`.
- `clients.CLIENT`: required `provider`, `model`, `allowed_models`. Pi permits
  `anthropic` or `openai-codex`; Claude declares `anthropic`; OpenCode may declare
  `anthropic` or `openai` (official native worker prerequisites are mandatory).
  Declarations are not a supported-auth claim. IDs contain only letters, digits,
  dots, underscores and hyphens, start alphanumeric and are at most 128 characters.
  Default model must belong to `allowed_models`; empty/duplicate lists fail.
  Pi/Claude additionally accept `auth_source = "native_store"` (default) or
  `"anthropic_api_key_env"` (Anthropic only). The latter explicitly selects the
  existing host `ANTHROPIC_API_KEY`, never arbitrary environment names or a key
  stored in TOML. The key stays in a private fixed-route host forwarder; the guest
  receives only a non-OAuth placeholder, with no refresh or generic proxy route.
  Native credential precedence/ambiguous sources must be checked, not silently
  overridden. It is an optional existing-auth route, not an API-key fallback.
  Only Claude additionally accepts `outside_securestorage_confirmed` boolean,
  an explicit operator acknowledgment of the required outside securestorage
  override, not an automatically applied environment change.
- `profiles.NAME`: full `packages` list, optional `platforms`, `capabilities`.
  Profiles replace package lists; they cannot override filesystem grants,
  limits, provider, model, auth paths or environment. Package attributes are
  syntax-validated here, then built/audited by the locked resolver. Real `gh`
  selection is forbidden; transitive auditing is also mandatory.
- `projects.KEY`: nonempty existing `roots`, required `profile`, optional
  `allowed_profiles`, `allowed_clients`, `documents`, `documents_mode`,
  `worktrees`, `worktrees_mode`, `extra_grants`, `limits`, `github`, `ios`.
  Extra grants are `{ path = "...", mode = "ro" | "rw" }`.
- `limits.linux_hard`: `cpu_quota_percent` (200), `memory_max` (`"4G"`),
  `memory_swap_max` (`"0"`), `tasks_max` (256). Positive integer CPU/tasks;
  memory integer bytes or K/M/G/T suffix, swap may be zero. Project partial
  overrides retain other global fields. No resource opt-out.
- `limits.macos_supervised`: separate deferred declarations
  `accept_supervised`, `cpu_percent_budget`, `memory_budget`, `tasks_budget`.
  These never enable Linux fallback or Mac support.
- `github`: sample allow/ask/deny groups, `enabled`, optional `repository`,
  `extra_protected_branches`, `directory_grants`. Disabled by default. Named
  directory grants bind exact root/repository/capability; they do not grant files
  or inherit to other repos/roots. Project lists replace global lists.
  `default_branch_update = "allow"` is forbidden. Only scoped broker handlers,
  never raw host `gh`/Git, may use existing native host credentials.
- `projects.KEY.ios`: deferred `developer_dir`, exactly one project/workspace,
  and scheme. This does not start a host worker or permit Mac launch.

Most-specific canonical registered root wins without parent-policy inheritance.
Otherwise the first component under `source_root` is the project key. An unmatched
outside-source directory requires `--project-key`; this only names fallback
worktrees, not another registered policy. Registered projects permit their default
profile unless alternatives are explicitly listed. Selecting alternatives changes
packages only, not the project's filesystem or resource policy.

Baseline grants: launch directory RW, documents RO, project worktrees RW. Missing
optional directories are warned and omitted, not created. A nested cwd does not
add its checkout parent. A containing baseline RW worktrees grant replaces the
redundant launch grant; other overlaps fail. Filesystem root, whole home, known
auth/config/control stores, private registry/cache and runtime paths are protected.
Default redirected roots require explicit trusted overrides. Canonical policy
paths are not race-safe authorization: backend binds pinned descriptors.

## Native auth exceptions and session lifecycle

Existing native authentication, including supported subscription OAuth refresh,
is required. Unsupported providers, helper-based credentials, arbitrary URLs and
OpenCode host execution services fail closed, not converted to new API keys.
Account-home-derived auth locations are fixed by auth integration. Pi uses its
original `~/.pi/agent/auth.json` through a mediated auth filesystem, not a raw RW
auth-directory grant or automatic migration. Pi Anthropic literal stored keys are
recognized only with an explicitly matching read-only authfs adapter (no refresh,
command/template credentials or raw mounts); metadata acceptance is not launch
acceptance. Claude uses the explicitly prepared
`~/.local/share/agent-safe/auth/claude` layout for its original
`~/.claude/.credentials.json`. Nondefault outside auth layouts need separate
review, not inherited environment.

`agent-safe auth prepare-opencode` is the narrow named OpenCode approval action.
It requires a host TTY and the exact confirmation phrase
`PREPARE OPENCODE 2.2.5 DEFAULTS STOPPED`. The operator attests the already-prepared
outside version, stopped clients and default XDG/database layout. The helper only
validates existing canonical owned paths and writes a private metadata marker at
`~/.config/agent-safe/opencode-native.json`; it does not open SQLite, read tokens,
migrate databases or perform login. Doctor validates that marker and original
launch environment read-only. A marker does not bypass worker/native acceptance.
There are no path, environment, version or runtime flags for this command.

Preparation is an explicit offline operator action, with outside clients stopped;
never automatic at launch/doctor. Development tests use disposable fixture homes
only. See [auth setup and exact locks](agent-safe-auth.md). Doctor checks
path/permissions/alias and selected schema prerequisites without returning secret
values; launch revalidates them. Neither check is proof of native refresh parity.
The optional explicit Anthropic environment-key route has no native auth-file
mount. It relies on the already-supplied trusted host environment; agent-safe does
not load repository `.env`, `.envrc` or Bun preload configuration. Explain never
reads that environment value. Unsupported or ambiguous outside auth precedence
fails closed; it is never silently converted from subscription OAuth to a key.

Native auth access is a material exception; rotating tokens must retain native
shared locks. Raw writable Pi sharing is **not** a production route: command-valued
credential writes could later cause host execution by outside Pi. Its production
gate requires validated mediated storage that rejects executable credential
mutations while retaining native refresh/locking. Structural field checks alone
are insufficient: arbitrary OAuth-token replacement can switch the outside
client to an attacker account and expose future context. Real native-store launch
therefore remains closed pending integrated receipt/inference/account-bound proof;
a mounted FUSE view or warnings do not satisfy that gate. Missing authfs support
also fails closed. Claude also requires mediated credential-only writes and the same native
lock/outside-override guarantees; a prepared directory or warnings alone do not
authorize raw RW auth mounts. No user risk acceptance was requested or granted.
Do not claim generic selected-field secret isolation. The older
Pi directory-preparation utility is a fixture-tested alternative, not a production
CLI setup command.

Trusted generated client config/HOME are readonly; only private transcripts/data/
cache are writable. The protected authorization snapshot, native association,
registry, sockets and GC roots must remain outside **every** guest grant, including
auth mounts. Native tools never inherit host sockets or raw operation pipe FDs.
Model and access use the separate anonymous lanes in the channel contract; the
ordinary Bash `request_access` helper reaches only a private request-only loopback
service, never approval authority.

Session file grants require the native tool result to persist before stopping
all old scope descendants. Restart uses the same verified native conversation,
original policy snapshot and explicitly approved descriptors only; it must not
reread TOML to widen the session, choose the latest conversation, or repin paths.
Historical transcripts confer no filesystem/GitHub authorization. Cleanup closes
channels, pending approvals and retained descriptors, kills the full scope, and
removes GC roots only after all clients and host workers stop. Separate private
`host-tools-root` and `host-app-root` retain the immutable host metadata/dependency
closure and packaged source, even if an installed profile generation is removed.
They never enter the exact guest manifest or its `runtime-root`. Uncertain
teardown retains the roots for repair. Writable grants are direct: writes,
deletions and disk filling affect the host. Granted content may reach the model.

## CLI API and verification

`cli.ts` exports `runCLI(argv, runtime): Promise<number>` and `CLIRuntime` for a
statically generated immutable Nix entrypoint. Runtime supplies account identity,
cwd, output, `inspect(policy)`, `doctor(policy)`, `launch(policy)`, `approvals()`.
`host-ui/runtime.ts` exports `createRuntime({resolverBinary,hostToolsPath,helperRoot})`;
only the generated immutable entrypoint supplies these fixed paths. It reads
`helperRoot/helper.json` and packaged host metadata for actual artifact/helper
roots and source pins. Doctor resolves and checks an actual rooted profile closure,
then calls the shared Linux runner with a Bun-only readonly-bind/AF_UNIX/private-
loopback/seccomp/cgroup probe, never a native client. The native distribution helper
must also match recorded ownership, mode, version and SHA256. Probe state and GC
roots are cleaned after whole-scope teardown.

The factory composes resolver, native-auth inspection, TLS material and shared
session APIs; native launch remains gated by the engine's actual support report.
For mediated routes it starts the pinned host-only authfs helper, passes only its
branded handle to the engine, and lets the engine stop the namespace before
closing that view. Constructor failures close the caller-owned view; failed
setup/teardown retains private state/GC roots for repair rather than traversing a
possibly live FUSE mount.

The GitHub factory composes the bounded host service before namespace launch,
using only the repository from trusted account policy, not workspace Git config.
Bounded preflight fixes account/repository/node identity before registering the
combined file/capability host bridge. Its separate host-only TLS material and
service lifetime never become guest authority. The engine owns service shutdown
after guests die; the root also retains an idempotent failure-cleanup handle.
The original outside GitHub auth selection is checked before service creation;
competing token/environment paths fail explicitly rather than selecting a different
stored account. Only a validated fixed account session bus is handed to the host
credential helper, never guests. OS keyring parity is not established by file-token
fixtures. Protection is live remote default branch (unknown blocks writes) plus the
trusted extra-branch snapshot, not automatic server ruleset discovery.
The independently accepted third lane and real Root native-source assembly now
permit `github.enabled` with trusted repository policy and successful actual
preflight. File-token assembly and SecretService component verification remain
separate evidence, not a claim of complete OS keyring pipeline parity.

`host-ui/controller.ts` registers the engine's sticky approved-result observer
before launch, waits for the exact persisted native tool-result barrier, and
tracks `restartApproved()` as a transition rather than treating the old scope's
exit as final. It drains each new private PTY and sanitized backend diagnostic
stream, pauses/backpressures input across transitions, restores terminal state,
and closes the full engine on failure/interrupt. The old model request is held
before upstream forwarding, not followed by a guessed sleep or duplicate call.
The exact native conversation/scope is restored; interactive clients may await
normal user input. Automatic pending-turn continuation is not claimed or driven
by fake prompts/timed terminal typing.
The implemented host bridge registers only the engine's actual host authority,
and closes/revokes its control endpoint on teardown. Native-store refresh,
receipt/account binding and the GitHub guest transport have their own engine
acceptance matrix; Root production worker/operator preparation and native-source
composition have separate concrete proofs below. Neither matrix is inferred
from mocked session objects.
No runtime implementation is loaded from CLI flags or environment. CLI dispatch
unit tests use injected fixtures; they are not native client security acceptance.

```sh
APPROVALS_PYTHON=/PINNED/HOST/PYTHON/bin/python3 \
  bun test --timeout 0 test/agent-safe.test.ts test/agent-safe-cli.test.ts
# Optional real backend/closure probe; still uses a disposable fixture account home:
APPROVALS_PYTHON=/PINNED/HOST/PYTHON/bin/python3 \
AGENT_SAFE_TEST_RUNTIME_PACKAGE=/ABSOLUTE/BUILT/AGENT-SAFE-PACKAGE \
AGENT_SAFE_TEST_ROOT_TUI_PACKAGE=/ABSOLUTE/BUILT/AGENT-SAFE-PACKAGE \
  bun test --timeout 0 test/agent-safe.test.ts test/agent-safe-cli.test.ts
```

Verified source-factory receipt: **95 pass, 370 assertions, no skips**, including
both actual native TUI tests and the real fixture doctor against immutable
package metadata from `/nix/store/a5cx137bjkqzayh66a71bi0x7qy0bk9l-agent-safe`. It resolved/audited and
rooted the selected closure, validated native helper integrity, and passed actual
readonly-bind, direct libc AF_UNIX denial, private TCP loopback, seccomp/capability
and effective cgroup readback checks. Probe state/roots were removed; the fixture's
absent native auth correctly kept it not ready. Six real host-socket tests cover
separate CLI/registry/peer binding, forged/cross-session/replayed requests,
exact preview/duration, disconnect denial, shared GitHub capability revoke,
non-revocable file-session grants, permissions and deterministic expiry. Three
controller event-flow tests cover queued transitions, failure and interruption;
these are not native-client acceptance. The native AF_UNIX positive control
outside the boundary also passed. No real client credential or model call was
used. Strict targeted TypeScript and scoped `git diff --check` pass.

Both optional **actual immutable-root Pi and Claude TUI tests passed
(11 assertions each)** against that same package: real
factory/doctor/registry/controller, explicit host grant, old-scope stop, same native
conversation and persisted tool result, normal user continuation after restored
UI, approved file read, final rendering and normal Ctrl-D exit zero. Host roots
remain through awaited descriptor-worker close; all owned children are reaped
before CLI return, then all runtime/host roots and registry entries are gone.
It uses a generated fixture account/key and trusted fixed-route fetch mock, not
fake sessions or public fixture flags. Claude's initial onboarding connectivity
failure was fixed with synthetic private onboarding/public-placeholder approval
state, not a health allowlist or imported host state. The fixture explicitly
confirms only its rendered workspace and normal exit dialog as a user; it does
not seed project trust or add native permission-acceptance flags. These two proofs
cover only the approved Anthropic existing-environment-key route. Stored OAuth,
OpenCode and GitHub require their separately collected evidence.

Additional independently repeated Root proofs use immutable
`hm895nmp53xc62vr6kcixfj3bviba1xy-agent-safe`:

- **OpenCode production assembly and standalone TUI:** generated official native
  DB at the fake account's actual default data path, named preparation marker,
  real shared state, static production controller and bounded SDK worker. A real
  native model turn uses the stored Anthropic key through finite TLS transport.
  Standalone launch supplies no preset prompt: rendered input readiness precedes
  ordinary user input; rendered final output precedes normal Ctrl-D exit zero.
  Exact worker PID/preload and fetch records, bootstrap realpath, missing-control
  rejection before native client construction, worker reap and three removed GC
  roots are asserted. The same Root assembly separately passes the stored OpenAI
  key/Bearer branch (`gpt-6.1-sol`), asserting no Anthropic header, while the
  Anthropic branch asserts no Bearer header. The two provider cases pass together
  with 14 assertions plus child-process invariants; no diagnostic direct-SDK or
  standalone-fetch probe contributes to the model-turn count. These Root key
  proofs do not establish stored OAuth refresh by themselves.
- **GitHub native-source assembly:** real gh status, credential helper and `/user`
  account binding, trusted repository and Root host-bus selection, bounded service,
  separate capability authority; account/login drift refuses further target work.
- **Combined Root CLI:** real native Pi model/tool execution reaches the dedicated
  GitHub lane and actual bounded native credential/service assembly, returns its
  native tool result to the model, exits normally and removes registry/GC roots
  after worker reap. Only the private immutable fixture constructor instruments
  transport; authority and credential callbacks are not fabricated.

The latest scoped source suite passes **97 tests, 385 assertions**, including
actual Pi/Claude TUI and immutable doctor probes against that package. Four
private credential-assembly cases intentionally skip without their immutable
fixture inputs; their separately collected Root provider, GitHub source and
combined CLI proofs above are not included in that count. Strict targeted
TypeScript, formatting and scoped diff checks pass.

The OpenCode private fixture must copy the byte-identical supervisor into its own
immutable directory: a rejected earlier symlink fixture resolved the production
worker and bypassed TLS instrumentation. Obvious fake credentials may have reached
the vendor in that failed attempt; it is not mocked-egress acceptance. Current
proofs reject that bootstrap realpath and require the actual worker PID's preload
and finite TLS fetch. No real credentials or live model charges were used.

The real Unix-socket host bridge has independent fixture/Nix verification; full
native authentication/controller/client acceptance must still be verified for
each enabled route before advertising launch support. Do not mark complete
because command dispatch tests pass. No real host credentials, setup mutations,
live model charges, workstation default installation or Herdr changes are needed
for these deterministic command tests.
