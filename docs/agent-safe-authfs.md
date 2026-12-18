# Constrained native authentication filesystem (Linux)

**Production release gate:** receipt enforcement and canonical inference binding
are implemented and proven with generated credentials and unchanged native clients.
These storage proofs alone do not enable NativeStore: full runner FD/lifecycle,
packaging and independent acceptance remain the parent release gate. At this
checkpoint the real NativeStore constructor remains disabled. No raw-writable
auth fallback or implicit risk acceptance is permitted.

## Proven storage boundary

The maintained pyfuse3/trio feasibility gate passed: a harmless generated fixture
was mounted by the normal user using locked Nix Python packages and the existing
distribution-owned setuid `/usr/bin/fusermount3`. No privileged setup, global
install, real credential inspection, login or host configuration change occurred.
There is no custom FUSE wire protocol and no raw-writable-auth fallback.

Actual unchanged native binary fixtures now cover:

- **Pi 1.10.0, Anthropic and OpenAI Codex OAuth:** expired fake token, exactly one
  native refresh, streamed completion, persisted rotation reused without another
  refresh, and command-valued API-key poisoning denied with host data unchanged.
- **Installed outside Pi 1.5.2:** both providers reuse the credential rotated by
  inside Pi 1.10.0. Its native `PI_CODING_AGENT_DIR` selects private fixture config;
  unlike 1.10 it does not accept `--agent-dir`. Native auth code is unchanged.
- **Stored Anthropic literal API key:** Pi 1.10 and outside Pi 1.5.2 read the same
  native record; all writes are denied, with no environment copy or OAuth fallback.
  Commands, environment references and OAuth tokens disguised as literal keys fail.
- **Claude 2.1.232 OAuth:** native atomic credential write, streamed completion,
  outside-storage reuse without a second refresh, both OAuth locks visible and
  contending on the host while refresh is explicitly held, and malicious helper
  insertion/scopes mutation rejected before replacing the host source. Actual
  native variants prove receipt-authorized optional refresh-expiry creation,
  retaining an existing expiry when the response omits its TTL, and absence retention.

The trusted FUSE daemon is outside the first disconnected Bubblewrap namespace;
its sanitized view is bound at the original canonical auth parent/base. The second
native invocation uses the real backing host file in a separate disconnected
fixture namespace **without** the mediated mount. These are real host/namespace
filesystem views, not a claim that an unisolated client made a live provider call.
The host fixture attempts the same native lock `mkdir` while refresh is held and
gets EEXIST. Unrelated host credential entries remain unchanged and invisible.

These diagnostic namespaces mount system tools/store broadly. They are storage
proofs, not complete production runner/closure/seccomp/session acceptance. Parent
integration must run the production backend against the proven view. Real account,
managed-policy, turn-cancellation and arbitrary other-client-version parity are
not runtime established. Other static-key layouts, command/env-derived key stores
and OpenCode's auth/session DB are unsupported and must fail closed.

## Trusted host API and backend DTO

```ts
import { startAuthfs, isAuthfsHandle } from "../authfs/index.ts";
const view = await startAuthfs({
  client: "pi", // optional default; "claude" for the dedicated nested layout
  authType: "oauth", // default; "api_key" only for stored Anthropic literal keys
  binary: pinnedHostAuthfsBinary,
  sourceAuthPath: canonicalNativeCredentialFile,
  provider: "anthropic", // Pi also supports openai-codex
  stagingParent: existingCanonicalPrivateSessionDirectory,
  tools: { systemdRun: pinnedSystemdRun, systemctl: pinnedSystemctl },
});
// frozen branded handle:
// {schema:2, receiptBound:true, inferenceBound:true, client, authType, provider,
//  source, destination, mode:"rw", identity:{device,inode,filesystemType:0x65735546},
//  violation, beginRefresh, commitReceipt, cancelReceipt, getInferenceBinding, close}
```

All inputs come from trusted resolved policy/native-auth metadata, never the guest.
`isAuthfsHandle` checks a process-local WeakSet and rejects lookalike objects.
The helper must first emit exact protocol-2 readiness binding client, provider,
actual auth type and both capabilities. Legacy `AUTHFS_READY` is rejected before
branding; stale field-only artifacts cannot impersonate receipt support. Expected
auth type is checked against the actual record before readiness and cannot drift
or automatically fall back during a live view.
`identity` is actual mounted-root lstat device/inode and kernel statfs FUSE magic,
verified after daemon readiness and independent resource enforcement. The kernel
mount source name is exactly `agent-safe-authfs`.

After checking the brand and exact native-plan client/provider/destination, session
integration serializes **only** `{client,provider,source,destination,identity}` into
`spec.nativeAuthViews`. Never serialize methods, capabilities, auth type, control
records, headers, nonces, `mode` or `violation` into the guest DTO. The backend
pins the source with O_PATH, checks ownership/0700, dev/inode, FUSE type and mount
source, and rejects protected paths and overlaps with baseline grants, private
control/config/data and runtime directories. The original backing auth path must
not remain writable through another grant or alias; reject overlaps rather than
hiding a broad grant with an overlay. Never accept an arbitrary raw directory or
generic FUSE mount as this capability.

Pi source is canonical `.../auth.json`; destination is its original canonical
parent. Private Pi config contains `auth.json -> ORIGINAL_CANONICAL/auth.json`.
No Pi migration is required and the original host path/file remains in place.

Claude source must be canonical `AUTH_BASE/credentials/.credentials.json`;
destination is `AUTH_BASE`. Both base and credentials directories must be private.
Outside and inside clients must explicitly use the same
`CLAUDE_SECURESTORAGE_CONFIG_DIR=AUTH_BASE/credentials`. If setup is required, use
t68's explicit stopped-clients preparation/inspection API; do not silently move
real credentials or change outside environment. `CLAUDE_CONFIG_DIR` stays private
and separate. Neither HOME, settings, plugins, sessions, transcripts, an auth DB,
keychain nor host execution sockets are imported.

Stop and await the guest namespace before `await view.close()`. Close stops and
awaits the independent host service, unmounts, and removes private staging. It is
idempotent after success; teardown failures are reported and can be retried. Do
not delete state/GC roots blindly after failed teardown. No daemon descriptors,
`/dev/fuse` descriptor or daemon control socket enter the guest.

### Content-free rejection event

`view.violation` resolves once when the daemon rejects an unsafe operation or its
control channel unexpectedly dies. The daemon emits only literal
`AUTHFS_VIOLATION`, once per lifetime, never credential data, filenames or request
bodies. The private stderr diagnostic contains operation class/errno and, for setattr,
bounded numeric inode/flags/mode/size/handle metadata, once; never tokens or paths.
The controller should stop/fail the session on this event: **Bun 1.4.4 can ignore
close/FLUSH errno**, making an invalid write appear successful even though bytes
were denied. Python `os.close` receives EACCES; native fixtures assert unchanged
persisted host bytes, not a nonexistent Bun exception. Claude's rejected atomic
rename also returns an error synchronously. A dead daemon fails I/O closed.

## Private host-only refresh receipts and inference binding

The trusted producer implements `NativeAuthTransactions` from
`auth/native-forwarder.ts`. Daemon stdin/stdout are a private bounded JSON-lines
RPC channel, not a log, guest mount or control socket. Requests/replies are at most
1 MiB, with four pending controller requests and one refresh transaction per view.
Readiness and rejection metadata never contain credentials. Binding replies do
contain selected authentication headers: keep them inside the trusted forwarder;
never log, persist as metadata or serialize them to the guest/UI.

1. Before a vendor request, `beginRefresh(oldRefreshSha256, requestedScope?)`
   verifies the **current canonical** selected refresh token under owned native
   OAuth locks. Claude's posted scope must exactly equal canonical
   `scopes.join(" ")`; Pi forbids scope. An opaque nonce binds full source bytes,
   pinned physical source identity/mode/ownership and native lock generations.
2. The host forwarder parses a successful authoritative upstream response using
   `readNativeRefreshResponse`, then **awaits**
   `commitReceipt(nonce, {access,refresh,expiresInMs,earlyExpiryMs,refreshExpiresInMs?})`
   before releasing any response body to the native guest. No guest absolute expiry
   or nonce is accepted. Missing Claude refresh retains the posted old token;
   Pi requires the response refresh token.
3. The daemon owns receipt clocks. Its own client/provider fixes early expiry:
   Pi Anthropic 300,000 ms; Pi Codex and Claude zero. Codex uses response TTL, not
   JWT `exp`. Native absolute expiry must fall between the daemon's receipt-time
   and actual commit-time TTL calculations, with 1 second clock precision tolerance.
   There is no artificial short write/pending deadline: a slow runner or suspend
   must not discard an authoritative rotated refresh token solely due to elapsed
   time. Fake-clock tests cover both pre-pause and post-pause native calculations;
   source/lock generation/one-use guards invalidate independently of the clock.
4. A changed OAuth commit requires exact issued token strings, unchanged original
   full source/identity, still-owned lock generations and native expiry constraints.
   Authorization cannot be replaced/replayed; successful mutation consumes it once.
   `cancelReceipt(nonce)` is idempotent; failed upstream forwarding must cancel.
   Lock release, invalid proposal, source staleness and shutdown revoke receipts.
   An identical OAuth proposal does not rewrite host data. Literal keys reject
   writes even when identical and cannot begin a refresh.
5. Every inference uses `getInferenceBinding()` from the current canonical record.
   It returns only `authorization` or `x-api-key`, Codex's canonical
   `chatgpt-account-id`, and Claude scopes. The forwarder removes guest auth/account
   headers and injects this binding; the transport allowlist rejects other org,
   cookie and auth-header aliases. An arbitrary guest Bearer cannot select another
   account. This operation has no path/provider selector or general credential API.

The unchanged native protocol is not a distributed transaction with the vendor:
a process/machine crash or abandoned refresh after server-side rotation but before
a valid native commit can still require outside recovery. The mediator does not
invent a pre-native host write or automatic login/repair; it adds no short deadline
that unnecessarily loses an authoritative rotation.

Pi signing reads coordinate the **same native primary lock**, never stale cached
credentials. During an outside in-place truncate/write under that lock, ordinary
FUSE attributes/reads use the last trusted selected snapshot rather than parsing
transient empty/partial JSON. Startup/signing wait boundedly for that canonical
lock; they never take over an outside stale lock. Deterministic pure and real-FUSE
held-lock/truncate/read/restore handshakes prove this distinction.

## Exact native operations and write policy

Only the selected provider is returned in JSON. Full host state stays in the
trusted daemon and is merged on commit, preserving all unrelated entries/fields.
Strict complete UTF-8 JSON validation rejects duplicate keys, binary, empty/short,
nonfinite/oversized data and unauthorized added/deleted keys or type/metadata changes.
JSON numbers retain JSON-number semantics; booleans cannot masquerade as numbers.
Tokens are nonempty strings, bounded at 64 KiB; expiry is a finite nonnegative
safe JSON integer (JSON `0` and `0.0` remain equivalent numbers). Unknown fields, scopes, account/client identifiers, subscription
and rate-limit metadata are immutable.

| Client | Selected key | Mutable existing members |
| --- | --- | --- |
| Pi | selected `anthropic` / `openai-codex`, immutable `type:"oauth"` | `access`, `refresh`, `expires` |
| Claude | `claudeAiOauth` | `accessToken`, `refreshToken`, `expiresAt`, receipt-authorized `refreshTokenExpiresAt` |

Claude may create/update the optional refresh-expiry member **only** when the
trusted vendor response supplies its native-valid relative TTL. Omission preserves
its previous value or absence exactly; deletion or unsolicited creation is denied.
API-key types, command/config/helper fields, other providers and deletions cannot
be introduced or changed. Schema-valid arbitrary tokens still fail without an
account-bound one-use receipt; field filtering alone is never sufficient.

### Native locks, not substitute locks

Fixed native mkdir/rmdir/heartbeat operations are forwarded to the original host
names, with zero entry/attribute caching and no permanent transient-lock binds:

- Pi: `ORIGINAL_PARENT/auth.json.lock`.
- Claude OAuth: `AUTH_BASE/credentials/.oauth_refresh.lock` and sibling
  `AUTH_BASE/credentials.lock`.
- **Claude storage mutation:** `AUTH_BASE/credentials/.storage-write.lock`.
  This third native lock was observed in the unchanged binary's Ja().mutate path;
  initial strict mediation rejected it and retained the original file until the
  actual protocol was supported. It is not a custom mediation lock.

The view may heartbeat/remove only locks it created. Existing outside locks are
visible and contend, but stale outside takeover fails closed and requires outside
cleanup. Retained directory descriptors prevent inode reuse from making outside
replacement locks look owned. Pi commits require its native lock; Claude atomic
writes require all three native locks, preserving storage CAS/refresh serialization.

### Pi: synchronous close/flush transaction

O_TRUNC and bounded final nonzero ftruncate affect only private writable-handle
staging, supporting Bun's native writeFileSync finalization without touching host
size early. Write chunks never reach
the source until complete validation at synchronous FUSE **FLUSH** or FSYNC.
RELEASE only discards buffers; it cannot report close errors and never commits.
Commit checks native lock ownership, exact original full bytes and source inode,
then writes through a checked dirFD-relative O_NOFOLLOW regular-file descriptor,
handles short writes, finalizes size after writing, and fsyncs. The Pi inode is
preserved. Ordinary I/O failure attempts restoration. An **accepted** in-place
write is not process/power-loss crash-atomic, matching native writeFileSync; an
invalid/truncated proposal never touches original data.

### Claude: exact atomic temp ABI

The observed 2.1.232 sequence is exclusive creation of
`credentials/.credentials.json.tmp.<8 lowercase hex>`, writes, final ftruncate,
close, rename to `.credentials.json`, chmod 0600. The container directory already
exists; recursive mkdir receives EEXIST, not arbitrary directory creation.

Only these bounded virtual temp names can be created, privately in daemon memory.
Ftruncate is staged; FLUSH validates and seals the entire JSON before any host
write. Only sealed temp -> exact credential filename rename is permitted. On
rename, the daemon revalidates, checks all native locks/full bytes/inode, builds the
merged full host JSON, writes a private exclusive host temp via the retained source
dirFD, fixes mode 0600 independently of umask, fsyncs, rechecks the original, atomically
replaces it and fsyncs the directory. This deliberately changes the Claude file
inode, as native atomic replacement does, without following symlinks or replacing
an unchecked source. Invalid temp files can be unlinked; the source cannot.
Arbitrary rename, symlink/hardlink, special file, chmod/chown or other paths are
not exposed. Only the native fixed chmod 0600 is accepted. Outside host clients
must continue obeying their official locks; lock-ignoring host writers are not
serialized by mediation.

## Independent resource and platform limits

The host daemon has a separate systemd user service: CPUQuota 50%, MemoryMax
256 MiB, MemorySwapMax 0, TasksMax 16, RuntimeMaxSec one day. Startup checks manager
properties and actual `cpu.max`, `memory.max`, `memory.swap.max`, `pids.max` before
returning a handle. This is separate from the guest cgroup.

Daemon hard limits: 512 MiB address space (Python virtual baseline exceeds 256 MiB),
60 seconds total CPU, 64 descriptors, 1 MiB file size, no core dumps. Staging caps:
16 handles, one writer, 1 MiB per JSON buffer, 16 pending Pi truncations, eight
Claude temp names. Writeback cache is disabled, file reads use direct I/O. No
arbitrary host-path/command callback exists. The package runs isolated Python with
cleared environment and only immutable daemon/store sources. It is host-only and
must not enter the guest helper closure. This is an intentional necessary auth
filesystem, not a workspace overlay or disk-quota feature.

The daemon refuses root/mismatched real/effective UIDs. Source and ancestors use
no-follow dirFD traversal: root/user ownership and no group/world-writable ordinary
ancestors, private owned single-link regular source (writable for OAuth; literal
keys may be 0400). A root-owned sticky
temporary ancestor permits generated fixtures. `--doctor` checks kernel FUSE,
root-owned accessible `/dev/fuse` and executable root-owned non-writable setuid
`/usr/bin/fusermount3`. Missing prerequisites fail; never replace the distro helper
or execute agent code as root. Doctor does not open credential contents or claim
native launch readiness. Crash leftovers/stale outside locks require explicit
operator repair; cleanup does not delete replacement/outside locks.

## Package and reproduction

Import `nix/packages/agent-safe/authfs.nix` with **stable** pkgs. Existing flake.lock
pins official `github:NixOS/nixpkgs`, revision
`b6018f87da91d19d0ab4cf979885689b469cdd41`, nar hash
`sha256-twXPFqFsrrY5r28Zh7Homgcp2gUMBgQ6WDS98Q/3xFI=`: Python 3.13.12, pyfuse3 3.4.0,
trio 0.31.0. Do not pin shared dependencies to this checkout or install globally.

```sh
nix build --impure --no-link --print-out-paths --expr '
  let
    lock = builtins.fromJSON (builtins.readFile /home/firesquid/sysdef/flake.lock);
    source = builtins.fetchTree lock.nodes.${lock.nodes.root.inputs.nixpkgs}.locked;
    pkgs = import source.outPath { system = "x86_64-linux"; };
  in import /home/firesquid/sysdef/nix/packages/agent-safe/authfs.nix { inherit pkgs; }
'
AGENT_SAFE_TEST_AUTHFS=/PINNED/AUTHFS/bin/agent-safe-authfs \
AGENT_SAFE_TEST_LEGACY_AUTHFS=/PINNED/OLD-FIELD-ONLY/AUTHFS/bin/agent-safe-authfs \
AGENT_SAFE_TEST_PI=/PINNED/PI-1.10.0/bin/pi \
AGENT_SAFE_TEST_OUTSIDE_PI=/PINNED/PI-1.5.2/bin/pi \
AGENT_SAFE_TEST_CLAUDE=/PINNED/CLAUDE-2.1.232/bin/claude \
AGENT_SAFE_TEST_SYSTEMD_RUN=/PINNED/SYSTEMD/bin/systemd-run \
AGENT_SAFE_TEST_SYSTEMCTL=/PINNED/SYSTEMD/bin/systemctl \
AGENT_SAFE_TEST_PYTHON=/PINNED/PYTHON/bin/python3 \
/PINNED/BUN-1.4.4/bin/bun test --timeout 0 test/agent-safe-authfs.test.ts
```

Checkpoint daemon artifact:
`/nix/store/zkff8l8bvnpc2ksjdz2plirb9ndbfhyy-agent-safe-authfs`.
The complete suite passes **15 tests, 67 assertions**, including 15 deterministic
Python policy checks, real FUSE outside-write snapshots, actual native receipt
refresh/reuse, optional Claude expiry variants, literal-key parity, producer
private RPC/cgroup/teardown, live credential-type drift and stale-helper refusal. All credentials/TLS keys are generated fixtures, no external
provider requests or paid model calls. Synchronization is readiness records and
explicit refresh release, not sleeps or wall-clock assertions. Missing opt-in
executables explicitly skip corresponding tests; skips are not acceptance.
Targeted strict TypeScript checking is also required. Readability review keeps
conventional native SSE fixtures/resource argument lists rather than introducing
abstractions just for a score; codehygiene 0.5.0 reports an available 0.8.0 update.
