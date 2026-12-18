# agent-safe Linux delivery checkpoints

Manager: current sysdef agent. Scope: complete Linux steps 1–8; native macOS
remains disabled and documented separately. Each step needs independent manager
verification, then a scoped commit and push. Never count stubs, mocked security
checks, shell-only client tests or unsupported auth substitutions as completion.

Existing work: policy inspector, fail-closed CLI, sample config and Nix policy
check. Unrelated `hermes/config.yaml` changes are excluded from all commits.

| Step                                            | Status                     | Required evidence                                                                                                                                                          |
| ----------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Pinned official clients and profile closures | Complete; pushed           | Build locked artifacts, root exact runtime closure, audit executables including transitive gh, profile-switch tests                                                        |
| 2. Linux isolation                              | Complete; pushed `4bd3a24` | Actual namespace probes: filesystem modes, symlinks/traversal, nested mounts, Unix sockets/alternate syscalls, sanitized environment, private PTY, no privilege escalation |
| 3. Resources/lifecycle                          | Complete; pushed `cf9de9c` | Verify cgroup settings before execution; aggregate quota/memory/tasks and zero swap; cleanup kills all descendants on every exit/restart/failure                           |
| 4. Native auth and restricted model networking  | Complete; `f357d60`        | Existing provider auth/refresh works inside and outside; no broad host-state import or unrestricted proxy; actual streamed mock protocol tests                             |
| 5. Three real client adapters                   | Complete; `c87ba02`        | Real Pi/Claude/OpenCode start, streamed tool round trips, malicious discovery sentinels, exact known conversation resume with decoy                                        |
| 6. Host-only approvals                          | Complete; `b4ad407`        | Race-safe pinned targets, denial/expiry/replay, one-time UTF-8 regular-file read ≤1 MiB, exact grants/restarts, no inherited authorization                                 |
| 7. Scoped GitHub/Git                            | Complete; `f362d61`        | Existing host credentials only in bounded broker; exact repo/ref/workflow/default-branch policies; all approval durations/revoke; mock suite + opt-in live smoke           |
| 8. Full Linux acceptance                        | Complete; this commit      | Each pinned client passes common acceptance through native file and shell tools; operator docs; actionable doctor; no security bypass/fallback                             |

Commit/push receipts and exact verification commands/results will be appended at
each completed gate. If a required capability fails, record reproducible evidence
and the needed operator action; do not mark later dependent steps complete.

## Step 1 verification

Manager reviewed official source URLs/hashes, Nix definitions, resolver and audit
code, independently executed all three pinned binaries, and verified pinned
host Python imports plus gh/Git/OpenSSL versions. Ran:

```sh
AGENT_SAFE_TEST_RESOLVER=/nix/store/aab2axjqabj74hyavp8f6gs0kxy7cnj2-agent-safe/bin/agent-safe-resolve \
  bun test --timeout 0 test/agent-safe-packages.test.ts test/agent-safe.test.ts test/sandbox.test.ts
```

Result: 56 tests / 207 assertions passed, including real Nix profile builds,
exact closure readback, registered session GC roots and executable-audit denial.
The first attempt hit Bun's default five-second test timeout; `--timeout 0`
disables that harness limit without adding wall-clock assertions. Artifact builds
and Nix checks also passed (details in `agent-safe-packages.md`). aarch64 is only
declared/evaluated; native runtime validation is x86_64-linux only. Subagent t66
was collected and closed. No authentication or sandbox acceptance is implied by
this package checkpoint. Commit `85d7d81` was pushed via merge `2298670` after
integrating concurrent upstream changes without dropping work. Agent-safe package,
app and check outputs remain Linux-only; Darwin package attributes were evaluated
only to verify their absence, not to claim native support.

## Step 2 verification

Manager reviewed namespace/seccomp/FD/mount/PTY code and independently ran:

```sh
AGENT_SAFE_TEST_PYTHON=/nix/store/6434pdz2i2plxrd1kndl8cbpwwqx4h2x-python3-3.13.12-env/bin/python3 \
  bun test --timeout 0 test/agent-safe-linux.test.ts test/agent-safe-resources.test.ts
```

Result: 19 tests / 63 assertions passed. The namespace portion is 6 tests / 23
assertions covering real namespace IDs, capabilities/no-new-privs, readonly writes,
path traversal/symlinks, actual host socket denial, alternate syscall ABIs,
loopback-only networking, exact store mounts, private HOME/temp/PTY, pinned source
rename identity and actual nested-mount rejection. Shared runner prerequisites
include mandatory resource enforcement; there is no public no-cgroup fallback.
Resource acceptance is recorded in the separate step 3 checkpoint. Step 2
commit `4bd3a24` was pushed successfully.

## Step 3 verification

The same independent run passed all 13 dedicated resource/lifecycle tests:
actual default quota/memory/zero-swap/tasks before execution; exact configured
finite swap override; denied mismatched/missing cgroup enforcement; actual
aggregate CPU throttling, tasks denial and memory OOM under bounded fixture
limits; detached descendants removed on exit, stop, supervisor lease loss,
restart and interrupt. Additional fixtures prove 256 KiB PTY input/output
backpressure without truncation and anonymous operation pipes closed before
native client spawn. No sleep/deadline assertions are used. Targeted strict
TypeScript checks pass for runner and both suites.

The mandatory cgroup/readback implementation landed with the shared step 2
runner so no intermediate public runner bypasses limits. Step 3 adds its separate
resource acceptance suite and this verification receipt. No authentication,
provider networking or three-client product acceptance is implied yet.
Step 3 commit `cf9de9c` was pushed successfully.

## Later integration checkpoints (not completed delivery steps)

- Parent independently verified **27 Linux/kernel tests, 98 assertions** with
  Bun 1.4.4, pinned Python/systemd tools and the real authfs artifact
  `c6i7rr0mar04xxxnab627giysvarghw5`. This includes separate access/model pipes,
  access responses while the model response pipe is completely full, private
  wire redaction from presentation stderr, sanitized host subprocess env,
  collect-versus-stop race handling, actual branded FUSE mounting, filtered
  selected credentials, rejected command poisoning, persisted valid rotation,
  unchanged unrelated credentials and complete teardown. Raw-directory and
  runtime/control/grant-overlap auth mounts fail before client execution.
- Pi configuration uses a fresh private writable parent for native read-lock
  directories, with settings/models/prompts individually mounted readonly.
  Neither modified auth links nor extra configuration survive a new namespace.
- Parent independently collected the current approvals component: **53 tests,
  270 assertions**, including actual FIFO/Bash/native-helper transport,
  clean-proxy re-exec startup sentinels and authoritative grant-request IDs.
  Its completed specialist terminal was closed. A parent follow-up makes
  descriptor-worker close await real process/stdio reaping before host GC-root
  removal; **53 tests / 274 assertions** pass with this lifecycle check.
- Session specialist reports actual full-boundary runs for all three pinned
  clients: native file/shell tool round trips, denied paths, malicious startup
  discovery sentinels with positive controls, exact resume despite a newer
  decoy, and one-time host-approved UTF-8 reads without mount widening.
  These use fake authentication; they do not prove native auth parity.

Further independent parent receipts:

- **29 kernel tests / 105 assertions**, no skips, with latest authfs schema 2
  artifact `zkff8l8bvnpc2ksjdz2plirb9ndbfhyy`: actual mediated mount plus private host
  begin/receipt-ACK/native-write synchronization, filtered credentials, valid
  persisted rotation, three separate channels and observable GitHub EOF.
- **34 auth tests / 264 assertions**: canonical JSON/parser alignment, fixed
  routes, FIFO streaming/six-descriptor noninheritance, native expiry derivation,
  host-only header/refresh binding, actual retained-pipe `/proc` opacity and
  bounded terminal-SSE cancellation/drain without reconnecting the physical lane.
  The retained-pipe check also passes from a relocated `/tmp` source snapshot.
  Independently, the actual UID-1000 initial-user-namespace parent (confirmed
  owner of the guest user namespace) can reopen six pipes before hardening, but
  gets `EACCES` for all six, FD listing and `environ` after dumpable=0 while the
  helper still holds all six. UID 0 / `CAP_SYS_PTRACE` is not tested; this is
  defense-in-depth, not approval authority.
- All three clients' base/one-time/session-grant scenarios passed independently
  under the full boundary. The separate two existing-environment-key runs passed
  with **15 upstream requests / 9 native tools each**. Those two exact Anthropic
  ENV routes may report engine support; no native-store or OpenCode gate is
  enabled by that result. Fixtures now supply their own fake key, never use or
  print an ambient credential.
- **143 GitHub tests / 655 assertions**: actual bounded systemd worker, pinned
  native gh and Git HTTPS, immutable repository ID, shared approvals, 8 MiB FIFO
  transport, blocked synchronous-Git cancellation and detached-child cleanup.
  GitHub specialist collected and closed. Protection means the actual default
  branch plus configured extra branches; automatic server-ruleset discovery is
  not claimed. Workflow approvals allow once/session but never directory
  persistence; protected-ref updates and merges remain exact one-shot actions.
- **15 authfs tests / 67 assertions**, no skips on that same `zkff8l8` artifact:
  actual Pi Anthropic/Codex OAuth and outside Pi 1.5.2 reuse, readonly literal
  key, Claude atomic writes/all native locks and optional refresh-expiry variants,
  producer resource/teardown/type-drift guards and stale field-only helper refusal.
  Receipt retention has no artificial write deadline; deterministic nine-hour
  pause checks retain source/lock-generation/single-use binding and native TTL
  bounds. Authfs specialist collected and closed.
- **1 keyring test / 16 assertions**: real pinned gh 2.93 gets a fake secret from
  private real GNOME SecretService/libsecret/D-Bus, never a file/environment token;
  absent-before-seed/after-clear controls, fixed native credential protocol and
  verified 100% CPU / 1 GiB / zero swap / 128-task job cleanup pass. This is native
  storage component evidence, not authenticated network/broker/client acceptance.
  The fixture has no production/guest dependency; specialist collected and closed.
- **15 OpenCode auth tests / 160 assertions**, no skips on latest `d3ly5mv` /
  `w6wxxm4` producer artifacts: all five native auth
  methods, official crossprocess locking/rotation, explicit metadata-only
  operator preparation, and actual independent resource/lifecycle enforcement.
- Root CLI/bridge tests passed **88 tests / 314 assertions** plus the separately
  enabled real packaged-doctor test (**7 assertions**). Newer root/packaging
  receipts await final independent collection.

- **7 full native-auth engine scenarios**, independently passed with the paired
  `pmm6hz5` helper/resolver and latest `w6wxxm4` worker fixture: Pi Anthropic/Codex
  OAuth, Pi readonly stored key, Claude OAuth, OpenCode Anthropic key, legacy
  headless OAuth and token-sharing OAuth. Each performs **14 model calls / 8
  native tools**, exact durable-result/retained-FD grant restart and exact resume;
  each OAuth route refreshes once and each key route never refreshes. This
  authorizes only reviewed exact engine routes, not an overall product release.
- Latest immutable package `pmm6hz5` independently passes **8 tests / 320
  assertions**. Host-only EOF teardown fix is separately captured in `a5cx137`;
  final combined artifact/acceptance remains pending.

- The two remaining OpenCode browser/stored-OpenAI-key full scenarios also pass
  independently (**14 calls / 8 tools** each; one versus zero refreshes), completing
  all five reviewed auth methods. Exact engine getters are enabled; unsupported
  provider/source combinations still fail closed.
- Independent immutable `a5cx137` root Pi/Claude TUI tests pass **2 / 22 assertions**,
  including real registry approval, exact restored history, normal user continuation,
  normal exit, descriptor reaping and GC-root cleanup.
- Independent three-client GitHub composition passes with native clone/fetch/feature
  push/protected-default push, exact one-shot host approval, all six held pipes
  private from native `/proc` scans, and an explicitly acknowledged detached
  descendant killed before exact grant restart. Counts: Pi **18 calls / 12 tools**,
  Claude **18 / 12**, OpenCode **19 / 12**.
- Native GitHub credential startup independently passes **1 / 26 assertions**:
  unchanged production worker/credential adapter, real gh status/helper, exact-token
  HTTPS identity binding, account drift rejection and bounded cancellation/reaping.
  The immutable Root startup factory also passes **1 / 12 assertions** using that
  real bounded fixture, not a credential callback. This is file-token source
  assembly; real SecretService storage is the separately scoped component above.
- The combined engine matrix passes **33 / 33**, no skips. Its scripted mock now
  advances only on actual native tool-result IDs, not response dispatch; a
  deterministic repeat/gap regression preserves every Read/tool proof. Earlier
  combined failures are not counted as acceptance, and an unproven title-request
  hypothesis was removed without changing production transport or client behavior.

- Independent Root production OpenCode worker assembly and standalone TUI now
  pass with immutable `hm895nmp` / private `b73zrzs` test tools (**1 / 6 assertions
  each**, plus child assertions): real production controller/SDK, default-location
  metadata approval, canonical placeholder binding, actual native model turn,
  normal input/exit, worker-PID fetch trace and complete reaping/root cleanup.
  A missing-control negative fails before any model request. An earlier test
  package's symlinked supervisor could bypass the mock instrumentation and is
  explicitly rejected as evidence; copying the unchanged supervisor fixes its
  binary-path selection, with deterministic realpath/byte-equality build asserts.
  Only generated invalid credentials were present in those failed attempts.
- Independent combined Root CLI GitHub smoke passes (**1 / 4 assertions**, plus
  child assertions): native Pi model/tool -> third lane -> actual Root native
  credential/service factory and shared authority -> real gh/mock TLS -> persisted
  result -> normal exit/reaping. No fake credential callback or authority.
- The native gh adapter now rejects writable, symlinked or multiply-linked known
  credential/config files, closing the same project-hardlink backdoor class as
  trusted policy files. Metadata-only positive/negative tests pass **3 / 14**;
  no host credential/config contents or permissions are modified.

- Root OpenAI stored-key assembly now independently passes alongside Anthropic:
  **2 / 14 assertions** plus child checks, including exact Bearer versus x-api-key
  header exclusivity, actual bounded SDK-worker fetch PID and missing-control
  failure before model I/O. Anthropic runs the real standalone TUI with no preset
  prompt; OpenAI exercises the provider-specific request/stream branch.
- Current-source component acceptance passes together: **291 / 1493 assertions,
  zero skips** (kernel/resources 29, auth 34, authfs 15, approvals 53, adapters 16,
  GitHub 144). Native authfs fixtures explicitly create their private temporary
  roots under `/tmp`, matching the existing strict fixture input guard even when
  the Nix development shell sets a different `TMPDIR`; no guard was relaxed.
- Clean immutable build `7d74aihs` and both Nix checks pass. A fresh snapshot
  removed two already-deleted prototype files left by incremental copying; all
  packaged runtime source bytes match the checkout (only generated entrypoints
  differ). Packaging plus official SDK acceptance passes **23 / 480 assertions**.
  Current Root source/real Pi+Claude TUI acceptance passes **97 / 385** with four
  explicit optional fixture skips; all four execute independently with matched
  `q58mkk75`/`ynmmxkw7`/`8hr9z6cb`/`2bawi66k` artifacts, **4 / 30**, zero skips.

## Final Linux acceptance (offline native clients)

- Final frozen app: `/nix/store/1mbmfj4clqmm5krgj9ff7y2z3aaifr6m-agent-safe`.
  Both immutable Nix package/policy checks pass; source byte comparison has only
  the two expected generated entrypoint additions, with no stale prototype files.
- Full shared engine matrix: **33 / 45**, no skips, 213.19 s. All native auth
  methods, actual tool results, sentinels, one-time/session grants, decoy/exact
  resume, frozen policy, three GitHub lanes and detached-scope cleanup pass.
- Full combined Root policy/CLI/doctor/host-UI/native-TUI/assembly suite:
  **101 / 415**, no skips, 42.72 s. Uses final app plus SDK fixture `hlbp4w53`,
  native GitHub fixture `ql8b7fam` and Root GitHub tools `3r65kbil`.
- Final package audit: **8 / 320**. Official SDK: **15 / 160**. Current-source
  component bundle: **291 / 1493**. Native bounded gh startup: **1 / 26**.
  Private real SecretService component: **1 / 16**. Each passes with no skips.
  Across these distinct suites: **450 tests / 2475 reported expect calls**, plus
  Python/native child assertions; this is not one monolithic invocation.
- Strict host/guest/session/controller TypeScript, Ruff on the changed fixture,
  and scoped diff checks pass. Official SDK imports live in its separately built
  immutable upstream workspace, not root `node_modules`; a bare root typecheck
  including those SDK sources has unresolved vendor aliases and is not counted
  as a successful SDK typecheck. Actual official SDK build/execution is covered
  above. Readability review found no diagnostic on the changed fixture line;
  unrelated dense fixture diagnostics were not rewritten. Codehygiene 0.5 was
  retained (0.8 available), with no mutable/global tool installation.
- All specialist/test workers have been collected. Final systemd inspection
  shows no remaining `agent-safe-*` units. Successful Root runs remove all three
  session-owned roots only after actual worker/namespace reaping.

The scoped step 4–8 delivery commits follow the already-pushed steps 1–3;
remote push confirmation is recorded in the manager's delivery report. Native macOS,
UID0/CAP_SYS_PTRACE inspection, live-provider credentials/charges and joint native
OS-keyring account selection plus full Root startup are not claimed. The real
SecretService storage component and file-token Root assembly remain separate
proofs, not universal keyring parity. Passing component or
fixture suites does not enable production readiness. Later sources remain
uncommitted until their delivery gates are independently verified.
