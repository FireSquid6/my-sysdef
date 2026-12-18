# agent-safe: native macOS / Xcode handoff

## Read this first

The user explicitly deferred Mac implementation/validation to a later handoff.
Coordinate with the sysdef agent on `mac-mini` then; do not install privileged
components or restart production Herdr cores. No Mac OS/Xcode/runtime pair has
been inspected or approved. Intel Mac is unsupported until separately validated.
A VM is not a substitute for the native release gate.

**Linux is not finished either.** Current code implements policy inspection,
preliminary `doctor` checks and launch refusal, not an isolation backend. See
[agent-safe status and Linux backlog](agent-safe.md) before assuming any shared
session, adapter, approval, network or GitHub implementation exists.

User decisions superseding the initial spec:

- Standalone CLI first; Herdr integration is not part of current work.
- Existing Pi authentication must behave the same inside/outside, including
  OAuth refresh. Earlier discussion also called for retaining the other clients'
  existing auth. Do not enforce API-key-only auth or force a shared Anthropic
  route. Narrow auth/network exceptions need explicit implementation and tests;
  do not import all user state.
- Use existing authenticated host `gh` and Git credentials through a scoped host
  broker, not new accounts/tokens or direct agent credential access.
- Full v1 still requires all three clients on both platforms and opt-in native
  Simulator build/install/launch/test. Optional port publishing is deferred.

## Shared pieces available

- `scripts/agent-safe/policy.ts`: trusted host-home TOML, strict field validation,
  canonical project/profile mappings, grants and separate hard/supervised limits.
- `scripts/agent-safe/cli.ts`: narrow command grammar, JSON explanation,
  preliminary probes, explicit failing release gates, no client execution.
- `test/agent-safe.test.ts`: isolated-home deterministic policy/CLI tests.
- `docs/examples/agent-safe/config.toml`: two different project profiles.
- `nix/packages/agent-safe.nix` and root flake outputs: Linux inspector package
  and policy test. Darwin Nix outputs are not implemented.

Canonical path handling currently uses Node realpath/path components. This is
not proof of Darwin case/alias behavior or descriptor-pinned approval safety.
Keep shared policy logic separate from platform enforcement, but do not reuse
its pathname checks as race-safe grant authorization.

## Gate 1: feasibility on the actual Mac, before full native adapters

Record Apple architecture, exact macOS build, approved Xcode path/version and
installed compatible Simulator runtime. Inspect host requirements read-only;
`doctor` must not boot a simulator or switch selected global Xcode.

Demonstrate a kernel-enforced deny-by-default boundary on an actual agent and
arbitrary Bash descendants. Evaluate a version-pinned Seatbelt prototype or a
separately confined worker, not PATH filtering, TCC, a user account or Nix alone.
`sandbox-exec` is deprecated; a prototype does not imply support on future OS
versions. If no acceptable boundary passes, record **blocked release** and keep
native launch disabled.

Required probes:

- Allowed project/worktrees writes and documents reads; nested documents writes,
  siblings, home secrets and unapproved absolute paths denied.
- Canonical and common Darwin aliases (`/var`/`/private/var`, temp, volume paths),
  case behavior, symlinks and paths with spaces. Do not guess case sensitivity.
- Only selected Nix closures and enumerated loader/runtime/framework reads;
  no broad `/usr/bin`, Homebrew or Xcode executable allowance. Absolute launches
  of unrelated tools fail, including from shell descendants.
- Deny unrelated Unix sockets, Mach/XPC services and direct outbound networking;
  verify the exact model/auth/request transports work through the real clients.
- Private HOME/temp/state, no host executable configuration imports, no terminal
  injection/host PID control paths, no unintended privilege gains.
- Validate cleanup/descendant behavior on that exact macOS release, not just
  process-group assumptions. Do not affect unrelated host applications.

No comprehensive adversarial Mach escape audit is required, but common accidental
service connections must actually be denied by enforcement.

## Gate 2: supervised resource budgets

Implement trusted aggregate process supervision, separate from Linux cgroups.
Document CPU accounting, aggregate resident memory, process/thread accounting,
sampling, sustained-overage windows, termination latency and descendant limits.
Do not call this hard bandwidth/memory/task/no-swap enforcement. Per-process
rlimits or a wall-clock timeout alone do not meet the aggregate requirement.

Require explicit `limits.macos_supervised.accept_supervised = true`. Refuse any
hard-only policy the native platform cannot satisfy. Track native iOS jobs
separately: normal Xcode/Simulator work is not covered by agent budgets.
Use deterministic clocks/synchronization in unit tests, real load only in an
explicit platform acceptance suite.

## Gate 3: native iOS worker prototype and production capability

Trusted per-project declaration and an explicitly selected `macos-ios` profile
must both authorize the capability. A repository file or file-access approval
must never enable it. Extend the sample only after supported native behavior is
validated; an illustrative profile is:

```toml
[profiles.macos-ios]
packages = ["bashInteractive", "coreutils", "git", "ripgrep", "jq"]
platforms = ["aarch64-darwin"]
capabilities = ["ios_simulator"]

[projects.mobile-app]
roots = ["~/source/mobile-app"]
profile = "macos-ios"
allowed_profiles = ["macos-ios", "default"]
documents_mode = "off"

[projects.mobile-app.ios]
developer_dir = "/Applications/Xcode.app/Contents/Developer"
project = "MobileApp.xcodeproj"
scheme = "MobileApp"
```

Implement a narrow `agent-ios` request CLI backed by a bounded trusted worker.
The following command families are implementation candidates, **not validated
invocations on this Mac**:

| Operation | Xcode command family to validate |
|---|---|
| List runtimes/devices | approved `xcrun simctl list --json` |
| Acquire owned disposable device | `simctl create` with an approved device/runtime pair |
| Boot/stop/delete owned device | `simctl boot`, `bootstatus`, `shutdown`, `delete` |
| Build configured project/scheme | `xcodebuild` with fixed Simulator destination, derived-data/output paths and disabled signing |
| Install and launch built app | `simctl install`, `launch` using validated session artifact/bundle identity |
| Test and return diagnostics | fixed `xcodebuild test`/supported test pipeline and session-owned result bundle |

Pass an approved developer directory per job via a clean worker environment;
never run global `xcode-select --switch`. Raw xcrun/xcodebuild and Simulator
services stay inaccessible to ordinary agent shells. No arbitrary argv, build
settings, scripts, output paths, simulator IDs, tool paths, environment or
shell passthrough from the model.

Canonicalize the configured project and job artifacts. Use only session-owned
devices and session-owned or configured writable project output paths. Bound
job time, concurrency and output independently; cancel owned jobs and dispose
owned devices on session exit, restart or launch failure. Dependencies/runtimes
must be pre-provisioned by the operator, not installed on agent request.
Never mutate or terminate the user's unrelated simulators.

### Intentional native worker exception

Build phases/plugins/tests and Simulator apps may run with normal host-user
permissions outside the agent sandbox, reach host files/network, and escape the
agent budgets. Show this clearly in startup and `--explain`. Trusted per-project
capability enablement authorizes ordinary supported jobs without per-build
confirmation. A clean environment and disposable simulator do **not** sandbox
build code. This workflow is for trusted projects, not hostile dependencies.
Ordinary agent file-access requests still require host approval.

## Gate 4: adapters, auth and approvals on native macOS

Repeat real-client startup, discovery sentinel, streaming/tool, exact resume and
file-request acceptance on all three packaged clients. The locally inspected
Linux versions in `agent-safe.md` are research evidence only, not a Mac support
matrix. Verify package architecture/source/hash, exact upstream controls and
session persistence for the versions actually shipped.

Pay particular attention to Keychain/OAuth behavior: do not expose general
Keychain/XPC access to the agent to make one provider work, and do not silently
replace subscription auth with an API key. Pi shared refresh locking and
OpenCode credential/session-database coupling also need a native solution.
Do not connect OpenCode to an unrestricted host execution service.

Implement the same host-only approval separation and replay/expiry/target
integrity checks. One-time read is one regular UTF-8 file up to 1 MiB, not a
path-policy expansion. Session grants require stopping all old sandbox children,
recreating enforced policy, and resuming the exact known native conversation.
Mac grant changes are policy changes, not Linux bind mounts. A historical
transcript must not retain authorization.

## Release evidence to hand back

1. Exact supported macOS/Xcode/Simulator/client/architecture matrix.
2. Enforcement design and minimal system reads/execution/IPC/network allowances,
   plus any native-auth exception and supervised accounting limitations.
3. Full shared acceptance logs for Pi, Claude and OpenCode on native hardware,
   including denied paths/executables/services, grants and exact resume.
4. Native fixture app build/install/launch/test through each client helper,
   capability denial outside approved profile/project, cleanup and unchanged
   existing Simulator/global Xcode state.
5. Scoped GitHub and Git acceptance with host auth kept outside ordinary agents.
6. Operator setup, `doctor` diagnostics, opt-in live smoke procedures without
   secrets, and explicit failures for unsupported versions/capabilities.

Do not remove failing release gates just because prerequisites are installed.
Only enable the backend/version combinations whose actual tests pass.
