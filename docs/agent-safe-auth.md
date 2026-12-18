# Native auth and restricted model networking — Linux

This is component evidence and an integration contract, **not a declaration that
all Linux release gates are complete**. The authoritative decisions are
[auth](agent-safe-auth-contract.md) and [channels](agent-safe-channel-contract.md).
Tests use generated credentials and local mocks: no real login, refresh, account
migration, model charge, host CA installation or host permission change occurred.

## Supported-mode evidence

| Client / source | Evidence | Boundary / remaining constraint |
| --- | --- | --- |
| Pi 1.10.0, native-store Anthropic OAuth | Real binary: native refresh, TLS-terminated SSE, persisted rotating token reuse; separate authfs native proof | Selected-only mediated filesystem required; no raw RW file/parent mount |
| Pi 1.10.0, native-store OpenAI Codex OAuth | Same, including account JWT claim, native zstd inference and SSE | Trusted `transport:"sse"`; WebSocket upgrades unsupported |
| Outside Pi 1.5.2 with inside 1.10.0 | Authfs owner proved both providers: inside refresh once, real outside 1.5.2 reuses canonical persisted rotation with zero refresh | Outside 1.5.2 needs private `PI_CODING_AGENT_DIR`, not unsupported `--agent-dir`; other outside versions are not certified |
| Pi / Claude, explicit `anthropic_api_key_env` | Real Pi 1.10.0, Pi 1.5.2 and Claude 2.1.232: native API-key protocol with unusable guest key, host-only existing-key injection, streamed completion | Only existing `ANTHROPIC_API_KEY`; no new key/login, no fallback from failed OAuth, no custom/cloud endpoint |
| Pi native-store literal Anthropic API key | Authfs owner: actual 1.10.0 and outside 1.5.2 selected read-only view/reuse, denied writes; metadata supports readable 0400 files | `authFs.authType:"api_key"`, inference only, canonical native lock; no source migration or environment substitution; final host binding integration still required |
| Claude 2.1.232, native-store subscription OAuth | Real binary: explicit credential-only setup, native refresh with scopes, persisted reuse across private config roots; authfs owner also proved actual mediated atomic writes and native locks | Outside securestorage override must agree; mediated view still mandatory |
| OpenCode 2.2.5 persisted auth | Separate official-core worker/native fixtures cover legacy browser/headless OAuth, token-sharing OAuth, OpenAI key and Anthropic key | See [worker evidence](agent-safe-opencode-auth.md); dedicated host entry, private guest DB, exact native method, no host service/database mount |
| Shell credential helpers, environment templates, ambient OAuth-token overrides, cloud federation, custom providers/endpoints | Not certified by these adapters | Fail closed; never execute a generic host helper, import whole settings, use arbitrary URLs, or substitute an API key |

The authfs/worker acceptance ledgers are maintained by their respective owners:
[authfs](agent-safe-authfs.md), [OpenCode](agent-safe-opencode-auth.md).
Native tools/resume proofs belong to [adapters](agent-safe-adapters.md) and the
shared session engine. A byte-exact tool-payload transport test is not itself a
native tool execution test. No real user's account validity was tested.

## Why raw writable auth is forbidden

Pi API-key credential strings can contain native `!shell-command` values.
Granting an untrusted client raw RW access to host `auth.json` could persist code
for a later outside Pi invocation. Logout/corruption warnings do not solve this.
Production must expose a **selected-only mediated view**, preserve the native
credential type and unrelated providers/config, and validate refresh writes
before host commit. **String/shape validation alone is insufficient**: it permits
account-token substitution. OAuth writes need one-use host-verified refresh
receipts; every inference needs host-bound selected auth/account headers. The
real native-store engine remains gated until this integration is runtime-proved.
No raw-RW fallback, accepted poisoning risk or stale rotating-token snapshot.

Native-store modes let the client read selected OAuth or literal-key material;
the environment-key mode keeps its real key host-only.
That narrow exception is not permission to import host settings, extensions,
transcripts, SSH/keychain/DBus sockets or unrelated environment. Model access
necessarily permits sending prompts/tool results to the selected provider; this
is not a content-exfiltration firewall.

## Host metadata, source selection and setup

`auth/native-auth.ts` exports:

- `nativeAuthPaths(accountHome, "pi" | "claude")`: fixed trusted-account paths,
  not repository/environment-selected auth paths. Original sources are
  `.pi/agent/auth.json` and `.claude/.credentials.json`; Claude's prepared base is
  `.local/share/agent-safe/auth/claude`.
- `inspectNativeAuth(options)`: filesystem metadata only for native stores;
  environment-source plans do not read the key value. Returns
  `authType:"uninspected"`, `credentialSchemaVerified:false`. Canonical backing
  paths (including aliases in environment mode) are metadata, not credential reads.
- `resolveNativeAuth(options)`: explicit operator launch/doctor prerequisite.
  It privately validates selected schema/source without printing values,
  refreshing, logging in or making network requests. File reads are bounded and
  nofollow; parse errors never echo file contents. This is **not** an account
  validity or enforcement proof. `--explain` must not call either inspector.

Options: `client`, exact packaged `version`, `provider`, `model`, `allowedModels`,
`authRoot`, `originalAuthPath`, optional `authSource` and
`claudeOutsideEnvConfirmed`. `authSource` is only `native_store` (default) or
`anthropic_api_key_env` (Pi/Claude Anthropic only). Paths are supplied by the
trusted account-home derivation, not arbitrary flags/TOML paths.

Every plan has `authSource`, exact `policy`, sanitized `clientEnv`/`outsideEnv`,
warnings and **`authMounts: []`**. Native-store plans require
`enforcementRequired:"mediated-authfs"` and propose:

```ts
authFs: { client, sourceAuthPath, provider, canonicalMountPath, fileName, authType }
```

These are backing metadata, not mount authorization. The session starts the
validated authfs service and passes its branded handle to the Linux runner.
The resolved descriptor declares `authType:"oauth" | "api_key"`; uninspected
plans are not launch authority. Native OAuth must remain writable; stored literal
keys may be 0400 and the view denies every key/type/config write. Commands,
`$` templates and OAuth-shaped values disguised as literal API keys are refused.

All plans publish `protectedPaths`: known auth roots/original aliases and their
canonical backing file/parent, even when the selected source is an environment
key and the file contains only unrelated providers. Missing regular paths resolve
through existing ancestors; dangling auth aliases fail closed. The host access
engine must reject both baseline and later grant overlaps; never turn this
metadata into a raw auth mount.

Resolution also rejects known competing outside source/layout overrides before
reading credential contents. Pi's effective absolute agent directory must resolve
to the approved original file (including HOME/PI_CODING_AGENT_DIR mismatches).
Stored Pi providers own auth before ambient keys/tokens, so lower-priority env
alone is not a conflict. Claude rejects known competing token/key/FD, custom
endpoint, profile and cloud selections. A matching securestorage override permits
an unrelated config directory without reading/importing it. Explain reads none
of these environment values.

Pi's private agent `auth.json` link targets the original canonical file as seen
through that mediated view. Do not bind the raw source or its host parent.
Pi requires canonical basename `auth.json` in the current authfs interface.

### Pi: original canonical lock, no production migration

Production Pi keeps the original host file/path unchanged. The selected-only
view is bound at its original canonical parent **inside the namespace**, hiding
unrelated files there. Native `realpath`/`proper-lockfile` thus use the same host
`auth.json.lock`; mkdir/rmdir/mtime are mediated to that actual lock. File-only
binds with private adjacent locks, copied tokens, and permanent mounts of a
transient lock directory do not implement shared rotation.

`preparePiAuthStore({source,directory,allPiStopped})` and its explicit
`prepare-pi-store.ts --prepare --all-pi-stopped SOURCE NEW_DIRECTORY` CLI remain
a tested migration **alternative/fixture**, not the production mount plan. It
requires all clients stopped, private canonical parents, a writable private
regular source with one link, no live lock and same filesystem. It renames the
original inode and preserves its old path as a symlink; it never reads/copies
credentials or chmods existing state. Exclusive-link rollback cannot overwrite a
concurrent replacement. Interrupted/raced setup requires operator repair, not a
backup containing stale rotating tokens. Do not run it automatically at launch.

Outside-owned locks, including stale locks, are not silently stolen by authfs.
Operator/outside-native recovery may be required; this differs from unconstrained
outside stale-lock recovery and is not a claim of universal identical error
recovery. Normal cooperating lock/refresh/reuse paths are runtime-proved.

### Claude: explicit maintenance and three native locks

Use `--safe-mode`, **not `--bare`**. Bare mode changes authentication.
Interactive startup is a separate acceptance gate from headless `--print` proofs.
Pinned 2.1.232 onboarding preflight (`REc`/`wyg`) sends unauthenticated GETs to
`api.anthropic.com/api/hello` and `platform.claude.com/v1/oauth/hello`; the model
relay correctly refuses them. Do not add generic GET/proxy access. Official
artifact source also generates private eval `.claude.json` with
`hasCompletedOnboarding:true`, `autoUpdates:false`, and
`bypassPermissionsModeAccepted:false`. A minimal generated onboarding state is
preferred to importing host config, subject to actual interactive verification.
A separate actual pinned-binary `auth status --json`/file-syscall trace with
conflicting synthetic files confirms that this global file is exactly
`$CLAUDE_CONFIG_DIR/.claude.json` when the override is set; the decoy
`$HOME/.claude.json` was never opened. That trace does not itself prove TUI startup.
For explicit environment-key mode, the native approval selector is
`key.trim().slice(-20)` (not a cryptographic hash); only the public placeholder's
suffix could be recorded in private `customApiKeyResponses.approved`, never a real
key/host approval cache. This is not permission to autoapprove native tools.
`skipWebFetchPreflight` is unrelated to this onboarding check.
Exact official 2.1.232 embedded code uses `CLAUDE_SECURESTORAGE_CONFIG_DIR`
separately from `CLAUDE_CONFIG_DIR`. This is release-artifact/runtime verified,
not a claim of a stable public documented vendor API.

A dedicated auth base must contain only:

```text
AUTH_BASE/
  credentials/
    .credentials.json
    .oauth_refresh.lock/       # OAuth refresh
    .storage-write.lock/       # credential backend mutation
  credentials.lock/            # legacy canonical OAuth lock
```

Native file replacement stages `.credentials.json.tmp.<8-lowercase-hex>`, closes
it, renames onto `.credentials.json`, then chmods 0600. The mediated view must
validate sealed staged content before atomic merged host commit. A credentials
symlink or Pi's in-place-write adapter alone is insufficient. The actual native
backend lock is `.storage-write.lock`, not speculative `.credentials.json.lock`.

`prepareClaudeAuthStore({source,base,allClaudeStopped})` checks all native lock
locations, moves the original inode into this layout and retains its original
path as an alias. It returns only outside-environment metadata. Explicit command,
after operator approval and creation of a private auth parent:

```sh
bun scripts/agent-safe/auth/prepare-claude-store.ts --prepare --all-claude-stopped \
  /ACCOUNT/.claude/.credentials.json /ACCOUNT/.local/share/agent-safe/auth/claude
```

Every outside launch must then use:

```sh
CLAUDE_SECURESTORAGE_CONFIG_DIR=/ACCOUNT/.local/share/agent-safe/auth/claude/credentials \
  /ABSOLUTE/PINNED/CLAUDE
```

The utility does not install a wrapper or edit shell configuration. Host config
and conversations remain at their original locations. The trusted config
`outside_securestorage_confirmed` acknowledgment is set only after all outside
launch paths are updated. Without that override, outside refresh locks differ
and atomic writes may replace the old alias. No silent migration/assumed parity.
Even this dedicated base is **not a raw RW production grant**; authfs is required.

### Existing environment API keys: host-only signer

Example trusted configuration (the key must already exist outside; no secret in
TOML or the Nix store):

```toml
[clients.claude]
provider = "anthropic"
model = "claude-sonnet-4-20250514"
allowed_models = ["claude-sonnet-4-20250514"]
auth_source = "anthropic_api_key_env"
```

The sanitized plan requires `enforcementRequired:"host-env-key-injection"`,
contains only a fixed unusable API-key placeholder in `clientEnv`, and has no
`authFs`, host auth link, raw mount or refresh operation. The private host factory
`createAnthropicEnvForwarder(policy, trustedUpstream?)` captures only the existing
`ANTHROPIC_API_KEY`, strips caller `authorization`/`x-api-key`, and injects that key
on exact Anthropic inference routes. It never returns the key. Do not serialize
this closure or expose it as a guest token-resolution endpoint.

Pi source `auth/resolve.ts` establishes stored-credential ownership before ambient
fallback. The resolver therefore refuses env mode if that provider is already
stored; expired OAuth does **not** fall back to a key. It also rejects higher
priority auth-token variables, OAuth-token-form values, custom base URLs and
Claude cloud-provider selection. Claude's native `_U`/`ME` precedence depends on
mode/approved-key state; the explicit source enum is required, not a guess based
on a key happening to exist. Other helpers/profiles remain unsupported.

The guest gets only the placeholder. Pi still needs a **private writable empty**
`auth.json` (and canonical adjacent lock), linked from its readonly config; no
provider entry may shadow the environment. Do not put the real key in that file.
No Claude outside securestorage setup is needed for this environment-key mode.

## Host-bound inference and refresh receipts

`native-forwarder.ts` is host-only. Configure:

```ts
createModelForwarder(policy, undefined, {
  nativeAuth: createNativeAuthForwarder({ client, provider }, authfsHandle),
});
```

The second argument is `undefined` for the existing secure default fetch; a
trusted injected upstream is only a test/worker seam. There is no second network
engine. This callback runs after canonical request validation, uses only
the fixed URL/method, and remains inside the host job budget through receipt ACK
and response EOF/cancel. It is never supplied by a guest or serialized in a plan.

The private branded authfs capability supplies `getInferenceBinding()` (only
selected authorization/x-api-key/chatgpt-account-id headers),
`beginRefresh(oldRefreshSHA256, requestedScope?) -> nonce`,
`commitReceipt(nonce, receipt)` and idempotent `cancelReceipt(nonce)`. The hook
strips guest auth/account headers and injects the canonical binding on every
inference. Guest bearer/key values cannot choose another account.

Begin happens **before** the actual refresh POST. The daemon verifies current
source identity/full record, canonical owned native locks/generation and old
refresh hash; Claude's requested scopes must exactly match the current native
scope string, while Pi must omit scope. The successful real upstream JSON body is
read with a **64 KiB** cap. The receipt is only:

```ts
{ access, refresh, expiresInMs, earlyExpiryMs, refreshExpiresInMs? }
```

Receipt ACK is awaited **before** any token body is released to native code.
Non-200/failure cancels; malformed replies and failed ACK never release tokens.
Only exact one-use receipted native writes may mutate the source; scope/config
fields remain unchanged. Authfs must advertise and enforce the receipt/inference
binding protocol before its handle is admitted. Shape-only older helpers are not
a production fallback. Literal-key views remain read-only and cannot begin a
refresh.

Pinned native expiry algorithms (also source-verified outside Pi 1.5.2):

- Pi Anthropic: `Date.now() + expires_in*1000 - 300000`; rotated refresh required.
- Pi Codex: `Date.now() + expires_in*1000`, **not JWT exp**; rotated refresh required.
- Claude: `Date.now() + expires_in*1000`; missing refresh token retains the posted
  old token. Numeric `refresh_token_expires_in` gives another relative lifetime;
  omitted/non-numeric leaves the existing optional expiry unchanged via native QZu.

The daemon owns the clock and bounded native-write window; receipt timestamps
cannot assume the native process calls Date.now at the exact host millisecond.
Tests synchronize with promises/fake clocks, not sleep-based timing assertions.
Decoded Codex account claims/prefix checks alone are not signature/origin proof;
actual protected upstream response provenance and old-source binding are required.

## Network operations and transport

All operations require POST, an exact configured inference model and bounded
headers/body; no caller URL/method is accepted.

| Operation | Exact HTTPS URL |
| --- | --- |
| `anthropic.messages` | `https://api.anthropic.com/v1/messages` |
| `anthropic.betaMessages` | `https://api.anthropic.com/v1/messages?beta=true` |
| `anthropic.refresh` | `https://platform.claude.com/v1/oauth/token` |
| `codex.responses` | `https://chatgpt.com/backend-api/codex/responses` |
| `codex.refresh` | `https://auth.openai.com/oauth/token` |
| `openai.responses` | `https://api.openai.com/v1/responses` — explicit OpenCode worker policy only |

Beta query semantics are preserved end-to-end, not dropped during normalization.
Inference and refresh JSON are re-serialized from the validated interpretation,
inference Content-Type is forced to application/json, and the normalized byte cap
is rechecked. Duplicate model/refresh-token keys cannot select one value for the
host hash/check and another for the provider. Form duplicates are rejected.
Compression/length headers are removed/recomputed when bodies change. Tool string
values remain unchanged; arbitrary JSON whitespace is not a wire-preservation
promise. Body-signed routes are unsupported (none among the verified modes).
All other queries/paths/hosts/ports, GET, redirects, WS upgrades, arbitrary
CONNECT tunnels, cookies and proxy-authorization are denied. Refresh validators
accept only first-party refresh grants/client IDs with reviewed fields/scopes;
login/browser/device-code routes are absent. OpenCode refresh is host-worker-only,
not a new guest dynamic-client-ID refresh operation.

`transport.ts`: `ModelPolicy {operations,models,maxConcurrent}` and
`ModelRequest {operation,headers,body,signal}`. `createModelForwarder` snapshots
policy, caps host jobs 1–16 until stream EOF/cancel, request 8 MiB, response 32 MiB,
headers 16 KiB. Native identity/session/Anthropic beta/Stainless headers are
retained deliberately; response headers are limited to content type, retry and
request-ID fields. Errors never echo credentials or upstream exception bodies.
Zstd is decoded only for Codex/OpenAI Responses, with an 8 MiB decompressed cap
before JSON/model validation. Never decode without an output limit.

Default upstream requires validated **Bun 1.4.4**, explicitly sets `proxy:false`,
`tls.rejectUnauthorized:true` and bundled `node:tls.rootCertificates`. It does not
inherit host proxy selection, disabled verification or environment-added CAs.
No deletion-after-startup assumption. Trusted injected fixture/worker upstreams
must enforce equivalent controls themselves. Primary API references:
[Bun fetch](https://bun.com/docs/runtime/networking/fetch),
[Node bundled roots](https://nodejs.org/api/tls.html#tlsrootcertificates).

`tls-relay.ts`: `startTlsRelay({key,cert,policy,handle,onRefusal?})` binds guest
loopback, terminates TLS locally and rechecks authority/Host/method/path/model.
It never raw-tunnels or opens an upstream socket. Maximum 16 connections, one
request per TLS socket. `onRefusal` emits only fixed diagnostic reason strings,
never request/header/body values or arbitrary exception messages.

`pipe-transport.ts`: platform HTTP/1.1 framing on anonymous pipes.
`servePipeOperations({input,write},policy,handle,onRefusal?)` is host-side;
`createPipeForwarder({input,write},policy)` is guest-side. Async output writes are
awaited in ≤64 KiB chunks. A fixed physical-channel Agent pool key permits native
refresh and inference on different logical authorities; each message remains
independently host-validated. Default Agent listener cleanup is retained; a
30-request test checks actual error-listener counts and close cleanup.
Native SDKs may cancel at a terminal SSE event before the trailing HTTP frame.
The pipe tracks only fixed ASCII event headers (128-character line state), requires
a data-bearing blank-line dispatch and recognizes Responses completed/failed/
incomplete or Anthropic message_stop. A terminal cancel drains remaining HTTP
framing within the existing 32 MiB total response cap and holds the lane busy until
HTTP end, preserving the same Agent socket. Before-terminal aborts, malformed
transport and over-budget drains still destroy the physical pipe. JSON text
substrings and an undispatched event header cannot authorize this drain. There is
no reconnect, sleep, whole-body buffer or blind abort ignore; scope/lifetime close
still terminates the channel. Actual multi-native-tool Codex acceptance after the
immutable rebuild remains separate from these deterministic transport regressions.

One guest operation at a time is a documented limitation; concurrent native
model/refresh jobs need a multiplexed lane, not unbounded queued work.

`bootstrap.ts`: trusted `runNativeThroughRelay({argv,env,cwd,key,cert,caPath,policy,
readFd,writeFd,access?}) -> Promise<number>`. Exact Bun 1.4.4 is required:
older 1.3.3 inherited-FIFO closure was not safe. The working real-FIFO read adapter
is `Readable.fromWeb(Bun.file(fd).stream())`; output wraps the existing writable
PIPE in `node:net.Socket`. `fs.ReadStream`/Socket read alternatives stalled, and
`Readable.from(asyncIterator)` failed cancellation with a writer still open.
Actual os.pipe tests prove bidirectional large HTTP/SSE, natural teardown and
native-child noninheritance by all-FD device/inode identity, not just env names.

Optional `access:{readFd,writeFd,session}` uses a **separate pipe pair** and
`approvals/relay.ts`. Optional GitHub has a third independent pair, started and
closed directly by `session/guest.ts` with `github/relay.ts`; it is not multiplexed
onto model/access. GitHub helpers receive only namespace loopback port/session,
repository and pinned Git metadata. Bootstrap strips raw GitHub descriptor env
alongside model/access; actual six-FIFO all-inode noninheritance/natural teardown
passes. GitHub large service/client integration remains its owner's separate gate;
a plain kernel roundtrip is not that proof. Native tools receive only request-only
loopback URLs/ports and session IDs. Model/access raw channels remain independently
host-validated requests, not approval authority. Noninheritance alone was never
proof of parent `/proc`/memory opacity.

The trusted entry now calls `hardenBootstrapProcess()` **before any native version
probe or spawn**; direct relay callers repeat this idempotently. Fixed Linux
`bun:ffi`/already-loaded libc `prctl` sets `PR_SET_DUMPABLE=0` and verifies it with
`PR_GET_DUMPABLE`, failing closed. No new dependency, preload, public descriptor,
config switch or arbitrary ABI is introduced. Native exec may reset its own
normal dumpability.

Actual kernel diagnostic: private Bubblewrap PID/user/net/mount namespace with
all capabilities dropped; the bootstrap retains six real FIFO ends. Before the
guard, a native grandchild reopens all six by device/inode through `/proc`. After
the guard, it enumerates every visible PID/fd (including reaper PID 1), also probes
hidden fd directories by number, and cannot reopen any expected pipe. Bootstrap
self-stat confirms the ends were still held after hardening, and the active
model/access relays close only after the descendant exits. This is defense in
depth, not approval authority or a substitute for the final packaged-session and
three-native-core acceptance. No duplicate sandbox engine is implemented.

A separate `host-proc-probe.ts` measures the trusted **host parent**, not just the
native descendant, under the current `--unshare-all --unshare-user
--disable-userns --assert-userns-disabled --cap-drop ALL` boundary. The initial
user-namespace caller UID and the target namespace's ioctl-reported owner UID
both equal 1000 in this run. This is **not** a literal UID-0 or
CAP_SYS_PTRACE-holder test or a claim of opacity against those callers. Before hardening it lists the target fd directory,
reopens all six retained FIFO ends and reads the 208-byte synthetic-only environ.
After hardening, while the target self-confirms all six ends remain held, the host
parent's fd-directory lookup, all six reopen attempts and environ read return
**EACCES**. Namespace identity, uid_map and status remain readable. This measured
result is not a general `ns_capable` theorem; full-session tests correctly obtain
pipe identities from the host worker's opposite ends instead of assuming target
`/proc` remains inspectable. No environment contents or real credentials are
printed, only access results, lengths and namespace/UID metadata.

Native proxy settings point only to the loopback terminating relay;
`NODE_EXTRA_CA_CERTS` is its per-session CA. This applies to the native **guest**,
not the real host upstream trust store. Pi uses trusted `transport:"sse"`.
OpenCode requires `--standalone`, private state and the dedicated auth worker,
never its normal host execution service. Refer to adapter docs for full flags.

## Verification and provenance

Current scoped suite: 34 passing tests / 264 assertions plus strict TypeScript.
This includes deterministic receipt-ACK barriers, selected-header substitution,
readonly 0400 stored-key metadata, raw duplicate-token/model JSON, normalized-size
expansion, six-FIFO noninheritance and the existing 30-request listener check.
These do not replace actual daemon/packaged native acceptance.

From the trusted project Nix shell with Bun 1.4.4, Python 3 and OpenSSL:

```sh
bun test test/agent-safe-auth.test.ts
tsc --noEmit --strict --skipLibCheck --target es2023 --module esnext \
  --moduleResolution bundler --types bun --allowImportingTsExtensions \
  scripts/agent-safe/auth/*.ts test/agent-safe-auth.test.ts
```

Native scripts are diagnostic fixtures, **not the production runner**. Use a
disconnected Bubblewrap namespace with generated HOME/project/auth under private
`/tmp`, readonly auth source scripts at `/probe`, and trusted tool/runtime mounts.
The broader `/usr`, `/lib` and `/nix/store` diagnostic mounts do not prove closure,
resource, socket or full-session acceptance. Entry points:

```sh
bun /probe/pi-native-probe.ts /ABSOLUTE/PI_1.10 anthropic
bun /probe/pi-native-probe.ts /ABSOLUTE/PI_1.10 openai-codex
bun /probe/claude-native-probe.ts /ABSOLUTE/CLAUDE_2.1.232
bun /probe/env-native-probe.ts /ABSOLUTE/PI_1.10 /ABSOLUTE/CLAUDE_2.1.232 /ABSOLUTE/OUTSIDE_PI_1.5.2
```

Standalone `host-proc-probe.ts` creates its own private namespace and records
before/after host access results while a stdin handshake holds the target alive.
`claude-config-probe.ts ABSOLUTE_CLAUDE` similarly uses private HOME/config, a
conflicting decoy, denied outside networking and `strace` file operations only;
it reports which global file was opened and the public placeholder approval
suffix, never stdout credential values. Both include generated-fixture self-checks.

`proxy-native-probe.ts` additionally requires a readonly fixture `/etc/hosts`
containing `127.0.0.1 api.anthropic.com`. It starts a refusing local proxy and TLS
upstream, then a real subprocess with poisoned proxy/TLS environment. Positive
control uses the proxy; protected fetch rejects the untrusted certificate despite
ambient extra CA/disabled verification; an explicit test-only CA then verifies
the positive local TLS response. Binding local 443 was EACCES in this diagnostic
namespace, so the trusted fixture asserts the production fixed URL and remaps
only its local port. Production has **no** such URL/port override. No real API is
called and no host `/etc/hosts` or CA configuration is changed.

`fixture-probe.ts MODULE` executes the installed native file-storage backend on
generated files: symlink aliases, canonical lock, fake-clock ELOCKED contention,
rotation reuse, cancellation and failed-update cleanup. `source-probe.ts`
extracts the unchanged pinned storage class with proper-lockfile 4.1.2; that is a
source-class test, not a packaged-binary proof. Native binary tests are separate.
Pi source also deliberately detaches caller turn cancellation once refresh has
started (15s native timeout), persisting before lock release; this detail is
source-reviewed, not a new claim of SIGKILL-safe distributed token transactions.

Packaging artifacts used:

- Pi 1.10.0: `/nix/store/xrqixxn9waq74wy134fr171m3nj461lg-agent-safe-pi-1.10.0/bin/pi`
- Outside Pi 1.5.2: `/nix/store/r48jpk6iz81nlhm70rdfkibj8gphfjmj-pi-coding-agent-1.5.2/bin/pi`
- Claude: `/nix/store/f7pmzkwhydfd5x1rbwzn94p1f9x92f39-agent-safe-claude-2.1.232/bin/claude`
- OpenCode: `/nix/store/av87395qvhvbbwiqcx8clvs8a1x74zzs-agent-safe-opencode-2.2.5/bin/opencode`
- Bun: `/nix/store/0gk371kgjyv7s0az07hxjrl8g9k0pf3m-bun-1.4.4/bin/bun`

Official URLs/hashes belong to `nix/packages/agent-safe/clients.nix`. Reviewed Pi
source is GitHub revision `23b38e60d3506a7fefc2b31db65e680f4d7a8350` (v1.10.0),
`/nix/store/7w31s96i4bmy0vf6wzl3gakgbrfc2zqa-source`. SHA256:

- `coding-agent/src/core/auth-storage.ts`: `e985e018d633f5c5713b9ee48f3d22a75f034da6028f66efcdd7f91b3bff7781`
- `ai/src/auth/oauth/anthropic.ts`: `f72cd3bdb5d4fc8cc647487a69ed38464548c397062fbc2acfcef6431c9c0b0c`
- `ai/src/auth/oauth/openai-codex.ts`: `2b73b65d0a65b770708a4aead7d89c11f3656c4c2a1b055acd98a4186bab0865`

No Pi harness SDK/extension/custom-provider mechanism is used. No live account
or paid-model smoke was performed. Component evidence does not substitute for the
final packaged Linux engine acceptance and exact-session restart suite.
