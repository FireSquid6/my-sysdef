# agent-safe (development milestone, not a usable sandbox yet)

**Status: policy inspection, pinned client packages and audited closure resolver.**
No client can currently launch through the CLI. `doctor` returns nonzero while
Linux enforcement, adapters, approvals and scoped GitHub integration are in progress.
Step 1 evidence and the resolver interface are in [the package report](agent-safe-packages.md). This is not the completed Linux
deliverable or v1. Do not substitute `scripts/sandbox.sh`: its broader mounts,
host configuration exposure and optional host networking do not meet this policy.

## Agreed changes to the original requirements

- Work on Linux first. Native macOS/Xcode/Simulator implementation and validation
  are deferred; see [the Mac handoff](agent-safe-macos-handoff.md). Cross-platform
  v1 cannot be declared released without that gate.
- Leave Herdr launch integration unchanged for now.
- Preserve existing native authentication, explicitly including Pi OAuth and
  refresh. The original API-key-only/no-subscription-auth requirement is
  superseded. Do not force users to switch providers or buy API access, copy a
  stale read-only token snapshot, or claim auth parity without refresh testing.
- Use the existing authenticated host `gh` and Git credentials through a scoped
  broker. Do not expose host credential helpers, SSH agents, key material, or raw
  authenticated GitHub networking to ordinary sandbox commands.
- Optional preview/port publishing is deferred.

Authentication parity does **not** imply permission to import all host settings,
extensions, transcripts, sockets or environment. The precise narrow auth-store
and refresh/network exception is still an implementation gate, not implemented
security. Neither `--explain` nor `doctor` reads credential contents.

## Commands available now

From a tracked checkout:

```sh
nix run .#agent-safe -- --help
nix run .#agent-safe -- pi --explain
nix run .#agent-safe -- claude --explain --profile rust
nix run .#agent-safe -- doctor opencode
```

For development without building the package:

```sh
bun scripts/agent-safe/cli.ts pi --explain
bun test test/agent-safe.test.ts
nix build .#checks.x86_64-linux.agent-safe-policy --no-link
```

Run from the intended project. An unmatched path outside `~/source` requires
`--project-key KEY`; this only assigns the fallback worktrees key, never selects
another project's policy. Register outside-source and linked-worktree roots in
trusted configuration when they need a particular policy. No arbitrary client
flags, config paths, environment overrides or resume IDs are forwarded.

`--explain` prints JSON with canonical cwd, mapping, profile/package attributes,
mounts/modes, limits, decision provenance, GitHub/iOS declarations, warnings and
explicit release blockers. It creates no session and resolves/builds no closure.
It does not claim that listed packages are installed or isolated.

`doctor` additionally checks executable availability, advertised cgroup v2
controllers, and communication with the systemd user manager. These are **not**
namespace, controller-delegation, effective-limit, closure or auth proofs. Each
missing implementation is a failing release gate; availability of host tools
never makes this milestone ready. `approvals` reports unavailable, not success.

## Trusted configuration

The sole policy location is the host account's
`~/.config/agent-safe/config.toml`, using the OS account home, not `HOME`,
`XDG_CONFIG_HOME` or repository configuration. Missing configuration uses built-in
defaults; malformed or unknown settings fail closed. The file and its `.config`
and `agent-safe` parent directories must be user-owned, nonsymlinked, and not
writable by group/others. Nothing changes their permissions automatically.
A group-writable existing `~/.config` currently causes policy inspection to fail
as well; review that directory's sharing requirements before changing it.

Copy and customize [the sample](examples/agent-safe/config.toml), also installed
at `<agent-safe-package>/share/agent-safe/config.toml.example`. Create the private
`agent-safe` config directory with mode 0700 and the file with mode 0600. The
sample's two project roots must exist; change them to your actual projects.
Do not put secrets in TOML or the Nix store.

Supported schema:

- `paths`: `source_root`, `documents`, `documents_mode`, `worktrees_root`,
  `worktrees_mode`. Paths are absolute or `~/...`; modes are `ro`, `rw`, `off`.
- `defaults`: `profile`, `allowed_profiles`, `allowed_clients`.
- `profiles.NAME`: a full `packages` list of Nix attribute names, optional
  `platforms`, optional `capabilities = ["ios_simulator"]`. Attributes are only
  syntax-validated here; closure building/auditing is not implemented. Explicit
  `gh` attributes are rejected, which is **not** a transitive-closure audit.
- `projects.KEY`: nonempty canonical `roots`, required `profile`, optional
  `allowed_profiles`, `allowed_clients`, `documents`, `documents_mode`, exact
  `worktrees` relocation, `worktrees_mode`, `extra_grants`, `limits`, `github`,
  `ios`. Explicit grants are `{ path = "...", mode = "ro" | "rw" }`.
- `limits.linux_hard`: `cpu_quota_percent`, `memory_max`, `memory_swap_max`,
  `tasks_max`; defaults 200, `"4G"`, `"0"`, 256. Memory strings accept integer
  bytes or integer K/M/G/T suffixes. Project limit tables partially override
  globals without resetting other fields.
- `limits.macos_supervised`: `accept_supervised` (default false),
  `cpu_percent_budget` (200), `memory_budget` (`"4G"`), `tasks_budget` (256).
  Separate from hard limits; not currently enforced.
- `github`: the sample's allow/ask/deny operation groups, optional `repository`,
  `extra_protected_branches`, `directory_grants`. GitHub is disabled in built-in
  defaults and explicitly enabled by the sample. Project overrides replace
  directory-grant lists, not union them. Directory grants name `root`,
  `repository`, `capabilities`; accepted capability declarations are `read`,
  `workspace_branch_push`, `issues`, `pull_requests`, `actions_view`.
  `default_branch_update = "allow"` is rejected: this exception must remain
  one-shot approval or deny. These declarations are not runnable handlers yet.
- `projects.KEY.ios`: `developer_dir`, exactly one `project`/`workspace`, `scheme`.
  These are declarations only and do not enable a helper or host worker.

Canonical component matching selects the most specific registered root, without
inheriting parent project settings. Duplicate canonical roots are rejected.
An unmatched source directory uses its first component below `source_root` as
key. A registered project permits only its default profile unless alternatives
are explicitly listed. Unmatched projects use global alternatives. Selecting a
profile changes only packages/capabilities, not file grants or resource limits.

Baseline mounts are the launch directory RW, documents RO and project worktrees
RW. Missing optional directories are warned about, never created. A nested launch
does not add its checkout parent. The separately declared baseline worktrees
mount may contain the launch directory; in that case it replaces the redundant
launch mount. Other overlapping grants are rejected, including writable paths
inside readonly ones. Filesystem root, whole home, broad host control/runtime
paths, known auth stores and trusted configuration are protected. Redirected
default roots require explicit configuration; redirected per-project worktrees
require an exact project override. Ordinary policy canonicalization is **not**
race-safe approval/enforcement: no launch or approval relies on it yet.

Writable mounts in the eventual backend will be direct. Deletions persist and
writes can fill the host disk. Granted-tree secrets remain visible by design.

## Client compatibility research (not completed adapters)

Local help/source inspection, without credential reads, auth commands or model
calls, found:

| Client inspected locally | Relevant controls | Exact resume candidate | Remaining gates |
|---|---|---|---|
| Pi 1.5.2 | `--no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve`, private config, offline startup | absolute `--session PATH` | Verify package-resolution side effects, SYSTEM/APPEND_SYSTEM precedence, refresh locking, provider/custom-helper compatibility and real mock tool round trips |
| Claude Code 2.1.232 | `--safe-mode` preserves auth; **not `--bare`**, which disables OAuth/keychain | `--resume FULL_ID` | Managed policy exception, version-specific auth directory overrides and refresh locks, startup/config precedence and mock tool round trips |
| OpenCode v2.2.5 | `--standalone` to avoid execution through host service; project discovery controls require verification | `--session ID`, after verifying it exists | Credential/session SQLite coupling, refresh synchronization, complete config/plugin/instruction isolation and real mock tool round trips |

These are **installed versions inspected**, not selected, Nix-pinned or validated
adapter releases. The repository's Pi flake input is a different version;
reverify controls against the actual packaged artifact before supporting it.
No client/platform row is approved for release.

Pi's writable `auth.json` and adjacent canonical lock are needed to coordinate
refresh with host Pi. Snapshot copying can break rotating refresh tokens.
Claude safe mode keeps managed policies; bare mode changes authentication and
is not an acceptable transparent substitute. OpenCode v2 keeps credentials in
its primary SQLite database and ordinarily uses a host background service;
sharing that database can also share conversations, while copying it does not
solve credential rotation. Do not mount the host state wholesale or attach to
the host worker to make a test pass.

Provider network routes depend on the existing auth mechanism. Narrow API-only
relaying cannot simply be assumed to support subscription/OAuth protocols,
refresh, custom provider endpoints or command-based credential helpers. Version-
gate supported routes and fail closed on unsupported ones; no generic proxy,
host-network or new API-key requirement as fallback.

## Remaining Linux implementation, in order

1. Pin all three official client artifacts and supported provider/auth modes;
   resolve full package closures from locked trusted Nix inputs; root them for
   session lifetime; audit executable contents including transitive `gh`.
2. Implement empty namespace Bubblewrap boundary, direct canonical mounts,
   nested-host-mount rejection, minimal proc/dev/private HOME and temp, sanitized
   environment/descriptors and an isolated terminal. Prove pathname Unix socket
   connections are denied from every descendant and syscall variant; a network
   namespace alone is insufficient. Block privilege and namespace escalation.
3. Apply and read back cgroup v2 quota, memory, zero swap and tasks before client
   execution. Verify controllers/delegation and kill the entire old scope on
   failure, exit, restart and interrupt. No resource opt-out or shell fallback.
4. Implement shared session engine plus the three version-gated adapters,
   synthetic trusted config, narrow auth/refresh integration, restricted model
   network transports and bounded brokers. Test startup, streaming and native
   tools through each real binary with deterministic mock upstreams.
5. Implement request-only in-sandbox transport, separate host approval interface,
   expiry/rate limiting/replay protection, descriptor-pinned target validation,
   capped UTF-8 one-time reads and exact-conversation restarts. Policy snapshots
   must not expand when TOML changes. Do not reuse host sessions.
6. Implement documented scoped `gh` handlers and authenticated HTTPS Git
   transport, both bound to canonical GitHub repo identity. Verify public reads,
   live default branch metadata, exact ref updates, workflow changes, cross-repo
   operations and host-only duration/revocation controls. Unsupported commands
   must not fall through to raw host `gh` or Git. Keep existing host auth/config
   unchanged; no token/agent forwarding.
7. Run the full Linux acceptance suite against every pinned client and fixture
   home, including native tools, load/cleanup, adversarial project config,
   grants/resume, sockets and denied direct networking. Keep tests deterministic.

Verified for this milestone: 50 policy/CLI tests pass directly and in the Nix
check; the existing sandbox regression test passes; targeted strict TypeScript
checking and `git diff --check` pass. Nix was built from a filtered temporary
source snapshot because this live checkout contains an unrelated socket and the
new files were not staged. No credentials were inspected, no live model requests
were made, and no host permissions/settings were changed. A real invocation on
this host correctly refuses the existing group-writable `~/.config` (mode 0771).
Codehygiene formatting feedback was applied; six remaining long-diagnostic-string
warnings were retained for clarity. Its available update is 0.8.0 (used 0.5.0).

Current tests exercise policy and fail-closed command behavior, **not security
acceptance**. Nix exposes `packages.<linux-system>.agent-safe`,
`apps.<linux-system>.agent-safe` and `checks.<linux-system>.agent-safe-policy`.
It does not install a workstation default, modify Herdr, or modify existing
sandbox scripts. Production installation should wait for working enforcement.
