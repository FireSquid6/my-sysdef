# Host-only approval primitives (step 6)

Status: independently tested engine, host primitives, request client, retained-FD
bootstrap and GitHub capability authority. **Not a completed launcher, approval
service, conversation resume or restart implementation.** Root CLI/session/native
adapter wiring and actual sandbox-to-supervisor pipe wiring remain manager work.
Nothing here reads host credentials or changes actual user configuration during
development. Persistence tests use disposable homes only.

## Files and APIs

- `scripts/agent-safe/approvals/index.ts`: `createApprovalSession(options)`.
  Supply immutable trusted launch identity (`session`, `client`, `project`),
  canonical original launch `cwd`, OS account `home`, validated `baseline` grants,
  absolute trusted `python`, and monotonic `now()`. Optional bounds default to
  120s pending lifetime, 128 total requests/session and 12 new requests/minute.
  `protectedPaths` must include host session/control state and all adapter-specific
  auth/control paths in addition to built-in protected locations.
- Returned **request-only** object: `submit(request)`, `status({session,id})`,
  `take({session,id})`, `wait({session,id})`. The host must never expose the sibling
  `host` object on this transport. A single pending waiter per request is allowed;
  content delivery consumes the result once, including delivery through `wait`.
- Returned **host capability**: `pending()`, `prepare({session,id})`,
  `decide({session,id}, boolean)`, `tick()`, `restartPlan()`,
  `transferGrants({directory,workerPid,token,requestIds})`, `audit()`, `close()`.
  Only authenticated host UI decisions may call `decide`; a string, CLI name,
  environment variable, same UID alone or agent-supplied PID is not authentication.
- `descriptors.ts` / `pins.py`: persistent host-only Python descriptor worker;
  no shell and no third-party dependency for pinning/reading. Worker stdin/stdout,
  its process descriptors, and bootstrap sockets must remain outside the sandbox.
- `channel.ts`: `serveRequestChannel(input,output,session,requestSurface,failed)`.
  Dedicated anonymous supervisor pipes, strict bounded newline JSON; only
  `request`, `status`, `take` verbs. A `request` response waits for the host decision.
  Failure/oversized input invokes `failed` (normally close/cancel the associated
  approval session). Normal EOF after a completed response does not revoke grants.
- `request_access.ts`: request-only Bun executable, not installed or added to the
  root CLI by this change. `--help` works without a session. Normal commands:
  `--path PATH --access read|write --reason REASON [--duration once|session] [--recursive]`,
  `status ID`, `take ID`. Read defaults to once; write/recursive defaults to session
  (still pending restart). `request` and `--mode ro|rw` remain explicit aliases.
  Production supervisor supplies `AGENT_SAFE_SESSION` and `AGENT_SAFE_ACCESS_URL`,
  an exact `http://127.0.0.1:PORT/request-access` endpoint inside the network namespace.
  It never accepts arbitrary upstream URLs or redirects. The single-purpose helper
  re-executes once with provider proxy variables removed if necessary: Bun caches
  ambient proxy settings at startup, so changing them after startup is insufficient.
  That clean child explicitly uses fixed `--no-env-file --config=/dev/null` flags
  before its script path: runtime flags are not present in `process.argv`, and
  dropping them would rediscover a project bunfig preload or `.env`. The initial
  packaged wrapper must likewise supply trusted no-discovery flags; the script
  cannot undo a preload that ran before main. This is process-local environment
  handling, not a host configuration change.
  There is no approve/host-socket option. Printed JSON is terminal-safe.
- `relay.ts`: production `startAccessRelayFd({session,readFd,writeFd})` returns
  `{url,close:()=>Promise<void>}`. Trusted guest bootstrap alone owns the separate
  request pipe pair, creates the private loopback HTTP endpoint and gives only its
  URL/session to the native client. Only fixed request/status/take messages pass;
  input16KiB, output7MiB, one active operation. Model pipes/authority stay separate.
  The FD wrapper requires the validated guest **Bun1.4.4**. FIFO input uses
  `Readable.fromWeb(Bun.file(fd).stream())`; output wraps the inherited pipe in
  `node:net.Socket` (no socket creation/connect). `fs.createReadStream` and a
  net.Socket input did not establish actual response polling. `Readable.from`
  read responses but hung teardown while the writer remained open; `fromWeb`
  cancels the pending reader and naturally exits. Actual Bun1.3.3 also leaked
  inherited FIFO identities into a native child, so it is not a production fallback.
  Generic `startAccessRelay({session,forward})` and `createAccessPipeForwarder` support
  isolated composition/tests; they do not add an access route to the model proxy.
  Guest-safe packaging contains **only** `request_access.ts`, `display.ts`, `relay.ts`;
  no imports of the host authority/descriptors/persistence modules.
- `operation.ts`: optional `createAccessOperation(session,requestSurface,failed)`
  is a strict host request-only callback for trusted composition, not host decisions.

The raw `AGENT_SAFE_REQUEST_FD`/`AGENT_SAFE_RESPONSE_FD` CLI fallback is a lower-level
fixture only: native clients' Bash spawns close extra FDs. It is not production
native tool integration. Use the loopback relay and dedicated separate access pair.
No raw request, bootstrap or model pipe FD may reach a native child.

The supervisor must drive `host.tick()` with its injected clock while requests
wait, cancel on session/host-UI/transport failure, and call `close()` at teardown.
There is no hidden background timer or unlimited pending queue. Terminal IDs and
nonce records are retained until session teardown (no eviction that enables replay).
Audit records contain bounded `{id,status,at}` only, never paths/reasons/content.

## Request and host UI contract

A filesystem request has exactly:

```ts
{ session, nonce, path, mode: "ro" | "rw", recursive: boolean,
  duration: "once" | "session", reason }
```

Relative paths are resolved lexically against the **original launch cwd**, never a
later agent cwd. Symlink components are rejected rather than followed. `recursive`
must be explicitly true for directory grants; a directory requested as a file
fails closed. Once means RO, nonrecursive, regular-file read only. Session grants
retain exact RO/RW and file/recursive-directory scope. Root, whole home, broad
system/control/auth locations and overlapping baseline/approved grants are
rejected lexically without stat. Host-supplied protected paths are additive.
Granted recursive trees can contain secrets; there is no claim of secret scanning.

`submit/status/take` do no target filesystem inspection. Before explicit host
approval, valid file/missing/type-mismatch targets have the same pending response,
even after host preparation; target availability is **host-only**. Host preparation
pins before returning the prompt. The prompt includes request ID, client, session,
project, exact normalized target, exact-file vs recursive-directory kind, RO/RW,
duration, untrusted reason and warning that approved content may reach the model
and RW writes/deletions persist. All displayed untrusted strings escape C0/C1,
DEL, bidi overrides/isolation controls and Unicode line separators. Host UI must
render these prepared fields, never interpolate original wire fields.

Stable final statuses:

- `denied` (explicit cancel/invalid request/rate or capacity limit)
- `unavailable` (target/worker/channel failure, unknown ID or wrong session)
- `expired`
- `approved-one-time-read`
- `approved-session-grant-pending-restart`

`pending` is the nonterminal state. Worker failures never fall back to ordinary
`realpath`/pathname reopening. Replay cannot repeat a decision or content delivery.
A new session starts with no prior requests/session grants. Baseline is copied at
construction, and restart plans copy only that snapshot plus explicit approvals;
TOML is not reread to widen an existing filesystem session. Filesystem grants have
session lifetime and no individual revoke API. `host.close()` invalidates the
approval authority and retained worker descriptors, but does not remove an already
mounted grant: actual revocation requires the supervisor to stop the entire old
scope. GitHub capability list/revoke is separate; never treat a filesystem request
ID as a persisted GitHub grant ID or claim metadata deletion revoked mounted access.

## Descriptor guarantees and bootstrap protocol

Pinning walks `/` and **every original component** using retained `O_PATH`,
`O_NOFOLLOW`, `O_DIRECTORY` for intermediate directories and `O_CLOEXEC` descriptors.
Only regular files or explicitly recursive directories qualify. Verification
compares dev/inode/type of each original name against each held parent and held
object. Renaming/replacing a file, replacing/renaming a parent, or retargeting a
symlink fails. No security decision relies on `realpath + reopen`.

A one-time read opens `/proc/self/fd/<held-object>` inside that same host worker,
never the requested pathname. It checks regular type, caps actual reads at
1 MiB + one detection byte, strictly decodes UTF-8, rejects binary C0 controls/DEL,
checks size/mtime/ctime against mutation during the read and revalidates the chain.
The pin is consumed; the model-facing content result is also consumed once. This
is identity pinning, **not immutable file contents**: writes to the same inode
before reading are not a stored-content snapshot. No mounts are widened for reads.

`restartPlan()` returns `{session,baseline,grants,requests}`; authoritative requests
are `{id,path,mode,recursive}` for every approved session grant (not bounded audit
history). Its objects are copied, not mutable authority state. It is descriptive,
**not launch authorization**: never feed paths into a path-repinning mount API.
The supervisor must verify the persisted native pending-restart tool result for
**every** request ID before transfer. Use retained descriptors:

1. Launch the trusted Linux pre-exec worker and obtain its actual host PID from the
   trusted service launcher (`session.bootstrap` from the Linux API). Generate a
   fresh 32-byte random token encoded as 64 lowercase hex digits. Use a new private
   0700 session directory outside every sandbox mount.
2. `const requestIds = plan.requests.map(request => request.id)` after durable
   verification of every exact native tool result;
   `const transfer = host.transferGrants({directory, workerPid, token, requestIds})`;
   `await transfer.ready` (explicit bound/listening synchronization).
   IDs must match the entire current approved list in plan order. New approvals,
   duplicate/substituted IDs or stale snapshots fail before bootstrap: there is
   no async durability-check-to-transfer expansion.
3. Supply `{directory,token,session}` to Linux `session.providePins(...)`.
4. `await transfer.complete`; errors deny the restart. Tokens are one-use even on
   failure. Session/worker failure must kill the entire pending scope.

Wire protocol at `DIRECTORY/approvals.sock`: AF_UNIX **SOCK_SEQPACKET**, socket0600,
parent0700, no symlink components. Worker sends one JSON packet `{session,token}`.
Server authenticates `SO_PEERCRED` UID and exact trusted worker PID plus a held
pidfd proving that process is alive; then constant-time token/session binding.
Server sends `{session,count}` followed by exactly `count` packets
`{path,mode,recursive}`, each with exactly one retained `O_PATH` FD via `SCM_RIGHTS`,
then EOF. Maximum128 grants. The worker must validate metadata against its trusted
plan, reject truncation/extra ancillary FDs/extra packets, validate regular/dir
FD type and mount restrictions, and close the bootstrap socket before untrusted
exec. `linux/pinned.py.receive_grants` implements the corresponding receiver.
The socket is removed after the attempt; no bootstrap socket FD reaches the agent.

`pins.py` also exports `HostPeer(pid,uid).decision(connection,session,requestID)`
and `host_listener(directory)`. Construct `HostPeer` from a trusted host-UI launch,
not a PID claimed on the wire; it pins process lifetime with pidfd. Host decisions
have exactly `{session,id,approve:boolean}` and a bounded five-second/4096-byte
frame. Unknown fields, session/ID mismatch, closed channel, timeout or wrong OS
peer fail. Engine state still enforces one decision per request. Socket permissions
alone do not distinguish same-UID agent processes: sandbox exclusion plus exact
peer binding is required. Root CLI still needs to construct this actual host UI
bridge; no public host approval daemon is claimed here.

## Distinct GitHub capability authority (step 7 consumer)

`capabilities.ts` exports `createCapabilityAuthority(options)` returning
`{authority,host}`. This is an injected host-broker API compatible with the GitHub
broker's `ApprovalAuthority`, **not an operation on the filesystem request pipe**.
Options bind trusted session/account/client/project/canonical launch root, clock,
resolved snapshot `directoryGrants` and optional trusted persistence adapter.
The same TTL/capacity/rate defaults apply; supervisor drives `host.tick()`.

`authority.authorize({session,account,repository,group,exact,durations,capability,reason}, signal?)`
returns a Promise resolved by a host decision. A trusted request-channel AbortSignal
immediately denies a pending request, removes its listener on completion and blocks
later host approval; pre-aborted signals also deny cached grants. Duplicate pending
calls with a different signal are rejected rather than accumulating listeners.
Cancellation before host decision/while previewing cannot persist a grant. Once a
host has explicitly approved an atomic directory commit, later cancellation cannot
retroactively undo that disk commit; the broker must still recheck the signal before
executing its operation. The broker must supply fully
structured, rechecked `exact` operations and canonical repository identities, not
raw shell commands. Repositories are case-normalized; root/repo/capability matches
are exact, not subtree/other-repository inheritance. Named directory capabilities:
`read`, `workspace_branch_push`, `issues`, `pull_requests`, `actions_view`. No
all-writes capability exists. Default/protected branch updates and merges are
once-only; workflow-definition changes cannot have directory duration. Underlying
GitHub broker still enforces policy groups, current default branch/ref tips,
GitHub permission failures and supported commands. Approval is not a GitHub token.

Host methods: `pending`, `prepare({session,id})`, `decide({session,id},
"once"|"session"|"directory"|"deny")`, `tick`, `audit`, `close`. Preparation yields a
terminal-safe prompt with root/account/repo/exact action, reason, warning and only
supported durations. A directory duration is offered only after a successful
trusted config preview. Once approval does not authorize another invocation;
session approvals bind the full exact operation. Directory approvals intentionally
authorize the named supported capability for the exact root/repository. Snapshot
grants from other launch roots do not inherit. `authority.list(session)` and
`authority.revoke(session,id)` list/revoke explicit grants; revoking a directory
grant must succeed on disk before removing it from the in-memory authority.

## Trusted TOML persistence (fixtures proved, no live config writes)

`persistence.ts` exports `tomlPersistence({python,home,configPath,root,project})`.
It implements `{preview(),commit(preview,grant),revoke(preview,id)}`.
The Python must be the locked Nix host Python **with maintained `tomlkit`**;
plain stdlib Python is sufficient only for descriptor work.
`persistence.py` touches only `HOME/.config/agent-safe/config.toml` and its private
lock/temp files when called by this trusted adapter. It does not create missing
homes/configs, relax permissions or read credentials. Missing/unsafe config denies
persistent duration, not a fallback writer.

Preview captures config dev/inode/size/mtime/ctime/content SHA256 and held parent
and launch-root chain identities; integer identity values cross JSON as strings
(no lost nanosecond precision). Commit requires the exact preview, revalidates
chain/inode/content and valid TOML, and uses a private0600 nonsymlink regular lock
in agent-safe0700, nonblocking `flock`, an exclusive0600 same-directory temporary
file, full writes, file fsync, atomic rename and directory fsync. File/link/unsafe
parent/mode/inode/content/project-selection drift denies without overwriting it.
Other host config writers must honor `approvals.lock`; this is not an atomic CAS
against an arbitrary privileged editor ignoring the lock.

The helper independently computes the most-specific registered project match and
checks the host-selected project key. Matched projects update
`projects.KEY.github.directory_grants`; unmatched roots update global
`github.directory_grants`. If a project inherited the global grant list, its current
exact list is materialized before appending the authorized capability, preserving
current semantics without changing the global list. Comments/unrelated settings
are preserved by tomlkit. Revoke removes only the selected root/repo/capability,
deleting an empty record and preserving every other grant. Existing running
filesystem policy is never reloaded; capability authority adds only the explicit
host-authorized capability. Configuration lacks an account field for persisted
grants: runtime authority binds the active launch account; no new account schema
is silently introduced by the writer.

## Verification and remaining gates

Run (use `hostTools.python` from the pinned package's host-tools.json):

```sh
APPROVALS_PYTHON=/nix/store/6434pdz2i2plxrd1kndl8cbpwwqx4h2x-python3-3.13.12-env/bin/python3 \
APPROVALS_BUN=/nix/store/0gk371kgjyv7s0az07hxjrl8g9k0pf3m-bun-1.4.4/bin/bun \
  ~/.nix-profile/bin/bun test test/agent-safe-approvals.test.ts
~/.nix-profile/bin/tsc --noEmit --strict --target esnext --module esnext \
  --moduleResolution bundler --types bun scripts/agent-safe/approvals/*.ts \
  test/agent-safe-approvals.test.ts
```

Verified: 53 tests and targeted strict TypeScript checking pass. Tests use fake
clocks, pipe/stdio synchronization and real subprocesses, never wall sleeps/deadline
assertions. Evidence includes original-file/parent inode
substitution, symlink retarget, special files, UTF-8/binary/size/exact-once reads,
replay/cross-session/expiry/rate/capacity, grant modes/overlaps, real request CLI
pipes plus actual Bash descendants using the loopback relay with deliberately
broken inherited provider proxies and no authority FDs, malicious project
bunfig/`.env` positive controls followed by safe initial launch and clean-child
re-exec with no sentinel execution, a separate actual Python
`os.pipe` FIFO fixture proving native dev/inode descriptor closure, full real host
approval/request/content response and natural guest teardown while the host FIFO
writer remains open (no forced process.exit), actual SO_PEERCRED rejection of an imitator process, actual SCM_RIGHTS held
inode transfer through the Linux receiver, capability scopes/list/revoke, and real
TOML comment-preserving fixture writes with drift and lock rejection.

Outstanding: real root CLI host-UI bridge; selected native-adapter loopback URL
and separate access-pair wiring and provider conversation handling; resource-enforced complete old
scope cleanup; exact-conversation restart using the retained-FD bootstrap and
known session identity; whole acceptance suite for all clients. No live OAuth,
GitHub mutation, user config write, full service restart or usable sandbox is
claimed by this independent module report. Original direct task restricts ownership
to approvals code/test/doc; Linux second-pair changes require the parent or direct
user scope amendment, not cross-editing this task's allowed files.

Codehygiene was run on the new code; formatting feedback was applied. Remaining
long-help/diagnostic strings and bounded validation-loop nesting were retained
rather than changing behavior for this early-preview linter. Installed0.5.0 reports
an available0.8.0 update; nothing was installed or upgraded.
