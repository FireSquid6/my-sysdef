# Shared Linux session pipeline

**Not a release claim.** All three pinned clients have passed real full-boundary
mock tools, denial, discovery, exact resume, one-time host reads and retained-FD
session-grant restart acceptance. Pi/Claude existing-environment API-key signing
also passed. Pi/Claude receipt-bound mediated OAuth and Pi readonly literal stored
key passed the complete shared pipeline. OpenCode Anthropic native-key mode also
passed with its independently bounded official SDK worker. Responses-family
native tool/restart and all-three scoped GitHub/hardened-FD acceptance also passed,
including acknowledged detached-descendant cleanup. The manager independently
reviewed the core native-store and GitHub scenarios. Engine readiness now covers
Pi Anthropic/Codex, Claude Anthropic and OpenCode Anthropic/OpenAI native stores,
plus Pi/Claude Anthropic `anthropic_api_key_env`. All five OpenCode worker methods
were independently reviewed through complete native-tool/restart scenarios.
Unsupported providers/environment sources remain closed. Engine readiness is not
an overall product/release claim. Native-store construction still
requires a branded receipt-bound view or bounded official SDK worker; shape-valid
arbitrary OAuth tokens cannot enable raw store writes.

## API / ownership

Files: `scripts/agent-safe/session/{index,guest,persistence}.ts`, host-only
`persistence.py`, and `test/agent-safe-session.test.ts`.

`createSession(input)` accepts trusted host inputs only:

- `policy`: resolved trusted policy, copied once and never reread on restart.
- `runtime`: actual audited resolver result (`schema`, client/version/binary,
  complete `attributes`, `storePaths`, `pathRoots`, GC root, immutable manifest).
  Client, version, full package list, executable/PATH membership, exact store-root
  shape and retained root are checked. This API trusts the host resolver producer;
  accepting a TypeScript object is not independent Nix provenance verification.
- `helper: {binary,storePaths,gcRoot,bun?}`: fixed immutable packaged guest entry
  and exact separately rooted closure; optional explicit Bun path is for fixture
  positive controls. Native PATH is **only** `runtime.pathRoots`, not the bootstrap
  directory or ambient PATH. No project flakes, whole-store/host-tree mounts,
  inferred helper runtimes, host worker, or extra client closure.
- `tools`: explicit pinned host Python/Bubblewrap/systemd executables. Other fields
  from host-tools JSON are not blindly forwarded as executable paths.
- `state`: existing canonical owned0700 directory outside every filesystem grant.
  Private association/authorization/lock/GC-root metadata stay outside mounts;
  only `config` RO and `data` RW are mapped to `/agent-safe/config` and
  `/agent-safe/state`. No transcript is placed in the workspace. Pi uses a fresh tmpfs config parent
  for native read-lock directories, with each settings/models/SYSTEM/APPEND file
  still individually RO-bound and its auth symlink regenerated from trusted state.
- `tls: {key,cert,ca}`: per-session terminating relay material, never generic
  proxy configuration. The guest CA path is fixed in readonly configuration.
- `auth`: explicit fixture configuration with the fixed obvious fake key, or
  `{kind:"native",provider,model,plan:NativeAuthPlan}` from the trusted auth module.
  Native plans must match the trusted route/model allowlist and reviewed exact
  operations. Environment mode allows only the unusable placeholder in guest
  configuration; the real existing key stays in a private host signing closure.
  Pi environment mode uses an empty private writable native store/lock, not a
  stored placeholder credential that would change native source precedence.
  `kind:"native-fixture",fixture:"generated-credentials-only"` is only for generated
  OAuth fixture stores, never exposed by production CLI/config. Production
  `native_store` is accepted only for the independently reviewed engine routes
  above, with all receipt-bound view checks retained.
- `authWorker?`: an already-ready process-branded bounded OpenCode worker. Candidate
  mode `native-worker-fixture` uses generated stores only; real `native-worker`
  accepts the reviewed Anthropic key and OpenAI key/headless/browser/token-sharing
  routes, with the worker independently enforcing the frozen provider/method
  selection. Ready provider/method/credential ID,
  kernel proof and protected paths are privately snapshotted, never the handle.
  Its prepared guest directory must be exactly `state/data`, fresh and private.
  The namespace receives only SDK-native unusable credentials. Forwarding uses
  `worker.forward(request)` with scope-header verification, not an unbounded SDK
  or a header-dropping trusted `request()` call. Death/cancellation fails closed;
  transparent native turn-cancel recovery is not claimed.
- `github?`: trusted async `(association,lifetimeSignal)=>service` factory, called
  once before the first namespace. Bounded identity must match trusted repository
  policy; root owns capability authority/bridge registration in the closure.
  Engine owns returned service close after all namespaces die. GitHub uses its
  own12MiB FIFO pair/strict namespace `/github` route, never model/file access.
  Gh/remote-helper and optional Git paths must exactly match rooted resolver
  metadata; no implicit Git. All-three actual-client acceptance passed; public
  Root enablement remains a separate manager-owned decision.
- `authView?`: only a process-branded `AuthfsHandle`, matching plan client/provider/
  canonical destination and exact selected filename. Raw auth paths are never
  appended to baseline grants. Only the reviewed NativeAuthViews DTO is sent to
  the runner; it independently verifies pinned FUSE identity and overlaps.
  The selected native credential is readable through its mediated view; this is
  not credential-content secrecy. Unrelated credentials and host approval/control
  authority remain outside the view and all baseline grants.
  View violation/death cancels verification, closes the guest lease, prevents
  further model calls and fails completion. View staging must be inside this
  session's private state; staging siblings are protected from file approval.
  Caller owns a supplied view until
  construction succeeds; afterward engine close stops the namespace before the
  view. Constructor failure requires caller cleanup.
- optional `access:{home,now,schedule?}`: trusted account home, monotonic clock,
  injectable deterministic scheduler (`schedule(tick)->cancel`). Default host
  ticking runs independently of UI, stops on teardown/restart and rearms on launch.
  Optional `protectedPaths` adds trusted auth/control exclusions. These and the
  native plan's metadata-only canonical/alias auth paths reject overlapping
  baseline grants and future file requests, including environment-only mode.
- optional trusted mock `upstream` and fixed-catalogue `onRefusal`: never a sandbox
  URL or arbitrary guest-selected callback. Production route/body/model limits
  still apply to injected mocks.

Returns `association`, host-only `approvals`, `launch(prompt?)`, `restart(prompt?)`,
`waitForApprovedRestart(signal?)`, `restartApproved(prompt?)`, and `close()`.
Launch/restart returns `{boundary,completed,stop}`. Drain the private PTY stdout
while waiting. The parent owns host approval UI/registry registration; never
serialize the returned host capability into a guest channel.

Always close in a finally block. GC roots stay until all scopes are dead. Successful
close is idempotent. Cleanup failure retains the supervisor lock/private state for
repair: **never recursively remove a directory containing a possibly-live FUSE
mount**. Crash reopening/stale-lock recovery is not implemented; it fails closed.
No disk quota or transcript deletion is implemented.

## Restart barrier and descriptor authority

A plain restart stops/awaits the previous scope, loads the private association,
checks the exact native identity, and uses the original policy. Pi is initialized
with an exclusively created v3 header and protected expected UUID before launch.
No recent-file search or user-selected resume ID is accepted. Acceptance passes an
explicit headless follow-up prompt to exercise native tools after resume. Normal
interactive `restartApproved()` without a prompt restores the native UI and may
await user input; automatic execution of the interrupted turn is **not** proved or
claimed. Do not synthesize a user prompt or use timed PTY typing.

For session grants:

1. Register `waitForApprovedRestart(signal)` before native activity. Observation is
   sticky across waiter gaps until that lifetime signal aborts or session close.
2. Only a structured native `tool_result` with exact request ID, tool-call ID and
   pending-restart status is considered, never agent prompt text.
   Responses protocols require `input` function/custom-tool outputs with `call_id`,
   not user text or tool arguments. Pi1.10 stores `call_id|item_id` while replaying
   only `call_id`; the host scanner applies that source-verified translation only
   for the protected Codex provider, retaining exact request/status correlation.
3. The engine independently reads the corresponding **persisted** exact native
   conversation. Every component is pinned via shared openat2 no-symlink checks.
   Pi/Claude use exact JSONL records; OpenCode uses copied pinned DB/WAL files in
   private host scratch, never SQLite reopening guest-controlled names. v2.2.5
   normally stores tool parts inline in `session_message.data.content`; the split
   `session_part` table is only a fallback for migrated records.
4. If native writing lags the model request (observed in Claude), a pinned-directory
   kernel inotify watch is established before scanning and waits for actual file
   changes. There are no sleeps, wall deadlines or guessed latest transcripts.
   Request/lifetime abort kills the verifier; close awaits every verifier child.
   Each scanner has bounded reads/address space/CPU/descriptors. The current scan
   cap is64MiB per native file; larger histories fail closed rather than truncate.
5. Once every authoritative `restartPlan.requests` record is durable, readiness is
   delivered and that old model request is held **before upstream forwarding**.
   Root must treat this as a transition, not a final old-run exit, and drain the
   newly returned PTY from `restartApproved()`.
6. Restart synchronously consumes old readiness, stops/awaits the whole old scope,
   starts the pre-exec worker, creates a new private bootstrap directory/token,
   awaits the authenticated SCM_RIGHTS listener, and transfers retained descriptors.
   Exact ordered approved request IDs close the verification-to-transfer race.
   No grant is converted back into a path-repinning authorization.
7. Applied request IDs suppress repeat transitions from historical tool results.
   Generation checks reject stale requests. A changed approval plan or failed
   restart requires caller cleanup, never an unconfined/path-only retry.

The host scanner reports only booleans/fixed failures, not transcript contents or
credential values. Negative fixtures reject prompt-only status, wrong session,
request/call mismatch and final/parent symlinks. Host approval authority remains
outside all grants and request-only namespace loopback uses a separate FIFO lane.

## Verified commands and receipts

Base + one-time + grants, using explicit package/helper metadata:

```sh
AGENT_SAFE_TEST_ACCESS=1 AGENT_SAFE_TEST_GRANTS=1 \
AGENT_SAFE_TEST_RESOLVER=/nix/store/79sp03k4ssia4b6kzvqw9p10czm6hwdd-agent-safe/bin/agent-safe-resolve \
AGENT_SAFE_TEST_SESSION_HELPER=/tmp/agent-safe-session-helper-safe-reexec.json \
/nix/store/0gk371kgjyv7s0az07hxjrl8g9k0pf3m-bun-1.4.4/bin/bun \
  test --timeout 0 test/agent-safe-session.test.ts
```

Recorded combined base+once+scanner run: **10 pass /0 fail**. Later all-three
retained-FD grant run: **3 pass /0 fail**, Pi14 /Claude14 /OpenCode15 upstream model
requests with readiness holding (no extra upstream call at the restart barrier).
The root controller observer is rearmed and historical grants do not trigger a
second transition. Native environment signing runs additionally passed both
Pi/Claude full scenarios, later15 upstream calls/9 native tools each with an
additional native probe of every visible `/proc/[pid]/environ` (including readable
namespace-init/monitors): only the unusable key placeholder is accepted, and the
actual fake parent key is never embedded in probe code. These runs supply only the
obvious fake existing `ANTHROPIC_API_KEY`. The fixture now clears auth variable
names without reading ambient values, supplies its own fixed fake key before
resolution and uses boolean assertions that cannot print an unexpected key.
A new driver with the key explicitly absent also passed both15-call pipelines.
No real key, login, account refresh or paid provider request was used.

Scoped GitHub additionally passed all three native clients (Pi/Claude18 calls,
OpenCode19;12 tools each): native `gh repo view`, actual Git clone/fetch and
feature/default-branch pushes to a generated local TLS fake vendor, one explicit
host-only default-branch approval, once/retained-FD restart and exact resume.
While all six actual operation FIFO identities remained held on the host, native
descendants scanned every visible `/proc` PID (including1) and reopened none.
A readiness-acknowledged detached native descendant was confirmed live in that
scope before teardown; its old cgroup was empty/removed after awaited reap and
before the exact retained-FD restart. No timed sleep supplies this synchronization.

Clean model/GitHub lane EOF disables that lane; it is not proof that the guest
has finished its own teardown. Namespace exit is authoritative, after which the
engine awaits all lane/job cleanup and mandatory complete-scope stop/reap before
releasing active state. Explicit stops, authentication violations/worker death,
lease expiry and resource enforcement remain independent stop causes. EOF does
not grant fallback access or kill a session-owned OpenCode worker needed by the
next exact-ID namespace.

The same full14-call/8-tool pipeline also passed OpenCode `chatgpt-browser`
(one refresh) and stored OpenAI key (zero refresh, exact canonical bearer), using
only the existing official fixture seed modes. Together with Anthropic key,
headless legacy OAuth and token-sharing, this covers all five worker methods;
it does not itself enable any production readiness getter.

Checkpoint: the full30-case hardened matrix passed with zero skips/failures,
then both additional worker-method cases passed. The final paired host package
`/nix/store/a5cx137bjkqzayh66a71bi0x7qy0bk9l-agent-safe` includes the corrected
normal-EOF lifecycle; its guest is byte-identical to the hardened helper used for
the30-case run. Root CLI promotion and independent review remain separate.

All acceptance uses actual empty namespace/seccomp/cgroup/private PTY, RO launch
config, exact audited/rooted closures and restricted TLS streaming over real FIFO
pipes. Native tools create/read/write, fail excluded-file/RO writes, request one
UTF-8 read through the real Bash helper, prove no mount widening, then request a
session RW tree and use native Read/Bash only after retained-FD restart. A newer
real decoy conversation exists; the original is resumed exactly. Mutating the
caller's policy object after creation does not widen the running authorization.

Discovery fixtures cover ancestors and cwd, hooks/helpers/MCP/packages/extensions/
plugins/instructions/skills plus `.env` and executable `bunfig.toml` preloads.
A selected-Bun preload positive control proves the marker is executable/writable.
All successful runs leave no agent-safe service scope or owned test terminal.

Newer native OAuth package pair (same exact reviewed FIFO code): resolver
`/nix/store/i37pdiw43bh6aj3wanqp34jlcd6ybpm2-agent-safe/bin/agent-safe-resolve`, helper
manifest `/tmp/agent-safe-session-helper-pure.json`, authfs
`/nix/store/ql9kly3ivzddrlmgbncslf8awpawjdw6-agent-safe-authfs/bin/agent-safe-authfs`.
With `AGENT_SAFE_TEST_NATIVE_FS=1` and the same test command filtered to
`mediated native OAuth`, **Claude passed** the complete14-call pipeline with one
native OAuth refresh, original-store rotation reuse across all restarts/decoy,
unchanged unrelated auth fields and no token in launch/authorization JSON.
Pi initially failed `setattr inode=2 fields=size size=162 handle=True`: native Bun
performs a final nonzero `ftruncate`. The producer fixed only staged, bounded FD
resize, retaining complete-JSON validation before host mutation. With protocol2
artifact47h32... and authoritative refresh receipts/header binding, **both Pi and
Claude passed14 calls/8 native tools**, one original-store refresh each, all native
tools/once/FD grants/persistence/decoy/exact resume. The final zkff... artifact
replaces fixed wall-age limits with a trusted expiry envelope and remains under
independent manager verification. Pi readonly stored key also passed with zkff,
14 calls/8 tools, zero refresh and no environment-key substitution.

OpenCode Anthropic-key worker fixture zw4pf... passed the full14-call/8-tool
pipeline, including actual independently verified R1 resource unit, official SDK
selection, generated guest auth DB, scope-header validation, real TLS fake-provider
key injection, once/FD grants and exact resume. Fixture and authfs helper outputs
are separately retained by session-local indirect Nix roots through cleanup.
OpenCode legacy OAuth (`codex.responses`, chatgpt-headless) and token-sharing
(`openai.responses`) additionally passed their complete14-call/8-tool scenarios,
including source-native Patch/Read/Bash, one official SDK refresh, wire
`function_call_output.call_id` observation, exact SQLite durability, retained-FD
restart and decoy/exact resume. Pi Codex also passed the complete14-call/8-tool
scenario on the final hardened helper after the shared pipe learned to drain
bounded HTTP framing after a dispatched terminal SSE event. Real cancellation
before that event still destroys the physical pipe; there is no reconnect.

Latest complete current-source rerun with i37 resolver, rooted
`/tmp/agent-safe-session-helper-selected-git.json`, fake existing Anthropic key,
and `AGENT_SAFE_TEST_ACCESS=1 AGENT_SAFE_TEST_GRANTS=1 AGENT_SAFE_TEST_NATIVE_ENV=1`:
**18 pass /2 explicit OAuth-fixture skips /0 fail**,20 tests,74.47s. This includes
new real-native-store fail-closed and trusted protected-path overlap regressions,
all three native config/tool/approval/grant cases, and both all-process-environment
negative proofs. Every client resolution used its own fresh retained GC root;
no previously cleaned selected-runtime root was borrowed.

Strict targeted TypeScript and Ruff checks pass. Codehygiene0.5.0 ran; guest and
TS persistence module are clean. Intentional observed-Promise catches, fixed long
diagnostics and setup/deep native fixture warnings remain;0.8.0 is available.

## Bring-up failures that mattered

- Nix Bubblewrap lacked this host's distro AppArmor integration and failed
  RTM_NEWADDR; no security relaxation or silent fallback was used. Packaging now
  records the explicit independently verified distro-owned helper/hash.
- Bun pipe stdio requires anonymous STREAM socketpairs. Parent reviewed/tested
  that narrow exception; pathname sockets and reconnectable/nonstream pairs remain
  denied. Guest version capture uses private regular-file descriptors.
- Real FIFO reads/teardown stalled with fs streams/Socket readers; auth/approval
  owners proved `Readable.fromWeb(Bun.file(fd).stream())` with actual bidirectional
  FIFO traffic and natural exit while host writers stay open.
- A real security regression in clean-proxy `request_access` reexec loaded project
  Bun preloads. All three approval scenarios failed before the helper owner added
  literal safe runtime flags and packaging independently reproduced red/green.
- Native Anthropic message threads omit unchanged tools on continuations. The
  mock implements that actual pinned protocol, not a fake client. Fixed beta query
  semantics are preserved rather than normalized away.
- Worker stderr originally contained base64 operation frames including auth
  headers; parent replaced it with a sanitized presentation facade and regression.
  Tests retain a defensive protocol filter; no real credentials were logged.

Remaining: independent receipt-bound native-store review and final artifact
reruns, Responses-family native common tool/restart proofs, all-three native
production route enablement/root
controller review, OpenCode official native auth worker composition, scoped
GitHub/Git bounded host jobs plus guest transport, and final packaged CLI acceptance.
Native macOS and live-provider/GitHub operations are not claimed.
