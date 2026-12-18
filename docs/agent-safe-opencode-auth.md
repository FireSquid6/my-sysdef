# OpenCode native authentication worker (Linux)

**Host helper and fixture proofs, not an enabled production sandbox.** No real
credentials/configuration were read or changed; no login, real refresh or paid
model request was performed. Root native-auth/session integration remains gated.
The original official CLI, auth implementation and licensing are unchanged.

## Pinned official public embedding

`nix/packages/agent-safe/opencode-auth.nix { pkgs, bun }` requires Bun **1.4.4**.
It fetches GitHub `anomalyco/opencode` at official tag `v2.2.5` commit
`9bbb8ce18c80f099e0e448775f59d965ead40a21`, unpacked Nix hash
`sha256-/a1czcXi12KWPXcESqplNdOZcjEs8gWCMO7w4nQYLkw=`. Metadata is in
`nix/packages/agent-safe/opencode-auth/source.json`.

Dependencies use that source's **unchanged** `nix/node_modules.nix` and
`bun.lock`, `--frozen-lockfile --ignore-scripts`, with no mutable/global install,
local source input, vendored OAuth rewrite or unlocked resolution. The upstream
node_modules hash differs with this runtime; the actually built x86_64-linux
output is pinned as `sha256-hV75d+Zs51vB6MfZ9luH1JB6jO+tqp9RYqqYyi3zQM4=`.
Other platforms are deliberately not advertised with an unverified hash.

The source workspace publicly exports `@opencode/core/*`, including Integration,
Credential, Database and provider plugin modules. The official registry also
publishes `@opencode/core@2.2.5`, public `./* -> dist/*.js`, GitHub Actions trusted
publisher, integrity
`sha512-6osbW17TBHXdjFPHKun/vhBLFTamUwXQdBgfte7/fDaVjI/N9MuuWTQA/Uq9mzzJ8pxQCEUePBB3He2We0xfIw==`.
The registry package is corroborating API evidence, **not** a second dependency
source. The standalone CLI tarball itself is not used as a source SDK.

**Host-only closure:** the complete locked workspace is about 2.1 GiB and includes
unneeded development/runtime packages. Never add it to the guest closure or use
its PATH as a sandbox toolchain. The package exposes the host module at
`lib/opencode-auth/worker.ts`, the fixed `bin/agent-safe-opencode-auth-worker`,
and two diagnostic fixture commands. There is no socket server, arbitrary host
execution, source loader or caller-selected executable.

## Public helper API and launcher prerequisites

```ts
import {
  startBoundedAuthWorker,
  isBoundedAuthWorker,
} from "./opencode-auth/controller.ts";
import type { WorkerConfiguration } from "./opencode-auth/protocol.ts";

// Root factory and session engine STATIC-import the SAME controller module.
// config is launcher-owned WorkerConfiguration, never guest/user route input.
const worker = await startBoundedAuthWorker(
  { state: associationState, config },
  tools,
);
if (!isBoundedAuthWorker(worker)) throw new Error("Missing bounded readiness");
const ready = worker.ready; // selected ID/method, protectedPaths, actual kernel proof
const response = await worker.forward(guestModelRequest); // keeps scoped-auth check
await worker.close(); // after every guest has stopped
await worker.exited;
```

`WorkerConfiguration` is exported by `protocol.ts`; `BoundedAuthWorker`,
`AuthWorkerReady`, `AuthWorkerTools`, `AuthResourceLimits`, `startBoundedAuthWorker`
and `isBoundedAuthWorker` are exported by `controller.ts`. The controller imports
only platform/pure transport code, **not the official SDK**. Its private WeakSet
brands only live, kernel-verified handles; copying/serializing a handle cannot
forge readiness. Closing/exiting revokes it. Keep functions out of structuredClone.
The guest bridge must use `forward(ModelRequest)`: it checks the presented opaque
native auth header, then projects only operation/body/signal/constrained beta.
`request(AuthRequest)` is the trusted-root capability, not a blind guest adapter;
dropping the guest header and calling it would incorrectly replace altered auth.
The immutable `runtime.json` controller path is provenance only, never a dynamic
source loader. Runtime/session must not call `inspectSelectedAuth`,
`createAuthWorker` or `prepareGuestAuth` directly or spawn an unbounded SDK child.

The internal library owns a process-global native-fetch guard: **never instantiate
it in a shared CLI/agent process**. Production uses the bounded controller below.
The callback override is for trusted fixtures only; omitted callbacks use direct
fixed inference with `proxy:false`, bundled `node:tls.rootCertificates`,
`rejectUnauthorized:true` and redirects disabled.

### R1 bounded unit and readiness

The controller starts a fixed `systemd-run --user --pipe --wait --collect` service.
Default finite limits are 100% CPU, 1 GiB memory, zero swap, 64 tasks. Immutable
`supervisor.py`, run with pinned isolated Python (`-I -S`), uses the **unchanged**
backend `cgroups.py`/`isolation.py` to read actual `cpu.max`, `memory.max`,
`memory.swap.max`, `pids.max`, and membership **before execing Bun/any SDK**.
Native readiness also verifies the actual Bun child remains in that cgroup.
No optimistic systemd-property acknowledgment or unbounded fallback is accepted.

The bootstrap creates FD3/FD4 itself, privately passes bounded configuration,
and owns a pidfd lease on the controller's PID plus start identity. Controller
death exits the main supervisor; systemd KillMode=control-group cleans the whole
unit. Close, request cancellation, model-body cancellation and channel failure
revoke the handle and stop the whole unit, not just the CLI/control subprocess.
Stop allows six minutes for the native five-minute lock/30-second refresh drain,
then systemd sends SIGKILL. Startup, stderr/control frames, queues and model
request/response streams are bounded. Direct cgroup.kill is the fail-closed
cleanup fallback if service control fails after verified readiness.

`ready.protectedPaths` is the canonical host database, its parent, native data,
config and state roots; never add broad HOME/tmp. Protect native data separately
when a custom database is outside that tree. The producer rejects a
noncanonical/symlink/hardlinked/non-0600 database, non-owned or group-writable
identity, and overly broad identity directories. The engine must reject baseline
and later filesystem grants overlapping these protected identities, including
aliases. Actual host data/DB and the native state root must match the outside
CLI; prepare other private inert Global directories explicitly before launch.
This metadata validation reads file metadata only, never credentials on the UI.

New-only `config.guestDirectory` is exactly `associationState/data`, prepared
inside the bounded unit before readiness/namespace creation. An existing data
directory is trusted as freshly prepared only with this live branded handle,
`ready.guestPrepared===true` and matching canonical path. On resume use null,
retain host-private expected ID/method and the same scoped token; no guest DB is
opened on the host worker. A canceled native turn kills this worker; transparent
TUI continuation is **not** claimed. Restart requires a fresh bounded worker with
the frozen binding, or fail closed and end the session.

### Internal dedicated process / pipe contract

Only the bootstrap starts the immutable worker binary with **no arguments**, cwd `/`, a clean caller
environment and only five anonymous stdio descriptors:

- stdin: existing bounded HTTP operation request pipe;
- stdout: corresponding operation responses, never metadata/logs;
- stderr: generic worker failures only;
- FD 3: host-private JSON configuration, then EOF, ≤64 KiB within 15 seconds;
- FD 4: host-only readiness JSON line
  `{ready:true,provider,credentialID,method,operation,guestPrepared,guestDirectory}`, then EOF.

FD 3 must never enter the sandbox. Its exact keys are `roots`, `database`,
`provider`, `models`, `sessionID`, `scopeToken`, `preparedNativeIdentity:true`,
`expectedCredentialID`, `expectedMethod`, `guestDirectory`. The ID/method pair is both null only for a
new association. Store readiness ID/method host-side and supply both on restart;
a changed native account/method is rejected, never silently rebound. They are
not user route settings and never enter the guest.
Unknown keys, nonabsolute root paths, unsupported provider/model/session/token
shape or missing explicit prepared-identity acknowledgment are rejected before
native initialization. The acknowledgment is **not** a substitute for launcher
ownership/canonical/version/setup validation. `roots` has exactly the nine native
Global fields. Keep actual data/DB and state locks host-side; other Global roots
can be launcher-private inert directories, not outside config/project discovery.

The package starts Bash privileged mode (`-p`, ignoring BASH_ENV), changes cwd to
`/`, then `env -i` **before Bun startup**, with `--no-env-file` and the package's
immutable inert bunfig; no Bun/Node preload, proxy, TLS override, inherited PATH
or project environment enters Bun. The caller should also spawn with a clean
environment (including no LD_PRELOAD). Both inference and the unchanged native
refresh callbacks ultimately use explicit Bun 1.4.4 `proxy:false`, not late env
mutation. The process-global refresh guard accepts only the selected native
refresh URL, POST refresh-token grant, ≤64 KiB request/response, no preconnect or
redirects; key mode permits no refresh. Actual vendor clientID/resource/refresh
logic remains unchanged. No generic proxy fallback exists.

The existing platform HTTP pipe server independently checks fixed route/model;
the entry also requires the association's exact placeholder auth header. It drops
all guest headers before calling the worker API. On pipe loss or signal it closes
operations and the native runtime. Parent supervision must reap the process and
ensure these host-only FDs cannot leak to native tools.

`provider` is exactly `openai` or `anthropic`. No method/credential/path/env knobs
are needed in the user route schema: inspect the native **active persisted**
credential once on explicit launch, then freeze its ID/method for the session.
This inspection is **not** appropriate for a credential-free doctor command.
Unknown methods, external/command/env credentials, custom key metadata, inactive
selection, account switch, wrong provider or unsupported method fail closed. No all-secret export
is exposed. Stored API keys remain native keys, not replacements for OAuth.

Before real use, the operator must explicitly approve the host identity/setup.
The launcher must validate and pin the actual canonical native DB **and state
lock root**, ownership and version; run a sanitized host worker process with no
project cwd/config/plugin/env discovery. Opening a native DB applies official
migrations and permissions, so an unapproved probe must not open real stores.
Do not infer custom outside XDG locations or silently change outside environment.
This implementation does not perform real host setup automatically.

### Explicit named default-layout approval

`preparation.ts` exports `prepareNativeOpenCode`,
`validatePreparedNativeOpenCode`, `nativeOpenCodeApprovalPath`,
`PreparationContext` and `NativeOpenCodeIdentity`. The root CLI's named
`auth prepare-opencode` action must use OS account HOME, require a host TTY and
explicit confirmation that **all outside clients are stopped**, the outside
release is exactly **2.2.5**, and it uses the default, unoverridden layout.
No source/path/runtime/environment flags or credential input are accepted.

```ts
const context = { accountHome: os.userInfo().homedir, env: process.env };
await prepareNativeOpenCode({
  ...context,
  allOutsideClientsStopped: true,
  confirmedVersion: "2.2.5",
  confirmedDefaultLocations: true,
});
// On every launch, before sanitizing env and before setting preparedNativeIdentity:
const identity = await validatePreparedNativeOpenCode(context);
// {version:"2.2.5", database, data, state}; other seven roots stay private/inert.
```

Fixed paths are `~/.local/share/opencode/opencode.db`, native data at its parent,
and shared native locks under `~/.local/state/opencode`. Nonempty outside
`XDG_{DATA,CACHE,CONFIG,STATE}_HOME`, `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`,
`OPENCODE_TEST_HOME`, `OPENCODE_CHANNEL`, or `OPENCODE_DISABLE_CHANNEL_DB`
are unsupported; a differing HOME is rejected. No alternate location is guessed.

Preparation checks existing canonical, user-owned, non-group/other-writable
ancestors/data/state; the DB and existing SQLite sidecars must be regular,
single-linked mode 0600 files. It **never opens/reads SQLite, credentials or
transcripts, migrates, chmods, moves, copies or changes native stores**. The only
new state is `~/.config/agent-safe` (0700 if absent) and its exclusive new
`opencode-native.json` approval marker (0600). An existing marker is never
silently overwritten. It contains schema/version plus canonical path/dev/inode/
owner identities for HOME, native data/state and DB, not tokens or credential IDs.
The marker is read through O_NOFOLLOW with ownership/mode/single-link and 16 KiB
bounds; every launch rechecks version, env and root identities. In-place native
refresh content changes remain valid; inode replacement or permission/layout
change fails closed. Production controller independently repeats validation and
protects the approval directory against guest filesystem grants.

Version/default-layout/client-stopped statements are **operator attestations**,
not an automatic outside-process or SQL-version probe. Revoke/reapprove explicitly
when outside setup/version changes; do not manually fabricate a marker. A stale,
invalid or missing marker is actionable unavailable auth, never an auth fallback.
This metadata approval does not replace kernel enforcement, actual SDK/native
proof or full session acceptance. Development tests use only generated homes and
an opaque non-SQLite sentinel DB, proving no DB content is required or mutated.

### Guest preparation, new association only

The following is the **internal bounded entry primitive**, not a UI/session API:

```ts
const guest = await prepareGuestAuth({
  directory: NEW_UNMOUNTED_LAUNCHER_PRIVATE_SUBTREE,
  provider,
  method: selected.method,
  scopeToken: associationTransportToken,
});
```

The parent must exist, be canonical, user-owned and non-group/other-writable.
Creation is exclusive; an existing directory/DB is rejected. The helper builds
only a **new guest** DB using official Credential APIs, under
`directory/data/opencode/opencode.db`; config/cache/state use the corresponding
`directory/{config,cache,state}/opencode`, and HOME is `directory/home`.
It returns `{ roots, database }`. No host credential value or account metadata
is accepted by this API. The sole guest entry has fixed ID
`cred_agent_safe_transport`, native integration/provider, and either:

- key: `{type:"key", key:scopeToken}`;
- OAuth: `{type:"oauth", methodID:SAME_NATIVE_METHOD, access:scopeToken,
refresh:"agent-safe-never-refresh", expires:Number.MAX_SAFE_INTEGER}`.

Persist the opaque transport token with the launcher-owned association and reuse
that binding on resume. **Never reopen/migrate/repair a guest-writable SQLite DB
host-side on resume.** Guest tools can mutate that DB; altered auth must fail the
fixed transport policy, not become new host authority. The launcher must prepare
before exposing the subtree and retain normal private transcript/resume handling.

Use the official native CLI with `--standalone`, private config and the reviewed
project/Claude/model-fetch/file-watcher/FFF discovery disabling flags. The actual
fixed OpenAI config tested is:

```json
{
  "providers": {
    "openai": { "settings": { "transport": "http", "encoding": "zstd" } }
  }
}
```

`http` is native SSE, not WebSocket. The built-in SDK is
`@opencode/ai/providers/openai`; tested model is `openai/gpt-6.1-sol`. Native keys
use their regular API route; Anthropic uses its existing native provider SDK.
Do not remap ChatGPT token-sharing to legacy Codex, Anthropic, or a new API key.

### Fixed operations

| Native provider / method                   | Guest operation        | Fixed upstream POST                             |
| ------------------------------------------ | ---------------------- | ----------------------------------------------- |
| openai / chatgpt-browser, chatgpt-headless | codex.responses        | https://chatgpt.com/backend-api/codex/responses |
| openai / chatgpt-token-sharing             | openai.responses       | https://api.openai.com/v1/responses             |
| openai / key                               | openai.responses       | https://api.openai.com/v1/responses             |
| anthropic / key                            | anthropic.messages     | https://api.anthropic.com/v1/messages           |
| anthropic / key, native SDK default        | anthropic.betaMessages | https://api.anthropic.com/v1/messages?beta=true |

Guest requests have operation, body, cancellation signal, and an optional
`anthropicBeta` only for Anthropic: at most five reviewed native feature names
(interleaved thinking, compaction, mid-conversation output config, fast mode,
thinking binding), ≤512 bytes. No arbitrary headers are accepted. The native
Anthropic SDK always uses the exact beta query, which must be explicitly allowed;
do not normalize it onto the plain route. No raw
resolve/refresh/list API, credential ID, URL, headers, session endpoint, prompt
execution endpoint, tools, arbitrary paths/env/source/config/plugin or commands.
The existing bounded TLS/anonymous-pipe bridge must independently validate the
operation, exact model, placeholder authorization and lifecycle. Do not expose a
raw worker/native service socket. The worker receives decoded inference bytes,
not guest-selected networking instructions. Both protocol and worker forward
canonical validated JSON and force application/json, preventing duplicate-model
or content-type parser disagreement. Model payloads necessarily can carry
user/tool content to the selected provider; this is not an exfiltration firewall.

Worker auth is resolved immediately before forwarding. Native OAuth refresh
never crosses into the guest: browser/headless use the official legacy token
endpoint; token-sharing uses the official dynamic clientID/resource endpoint.
The worker injects actual selected credentials and fixed session headers; legacy
Codex also uses native account/originator/beta headers. OpenAI OAuth requests are
recompressed as native zstd; keys use normal JSON, Anthropic its fixed version
and x-api-key. Only the constrained native beta feature field survives; no other
guest headers are accepted. Redirects/non-200/non-JSON-or-SSE
responses are rejected; only safe response content-type survives. Request ≤8 MiB,
response ≤32 MiB, one active request through stream completion/cancel; request
bytes and trusted selection are snapshotted. Close cancels an unconsumed stream,
then joins the vendor-owned selected-credential refresh through native
Credential.lock **before** disposing its global scope or restoring fetch.
Cancellation must not discard a rotating token between refresh and persistence.
Request cancellation has a 120-second runtime bound; native refresh work retains
vendor ownership/cancellation semantics, native lock wait ≤5 minutes and refresh
≤30 seconds. The production supervisor must own the worker process lifecycle too.

## Actual native crossprocess lock, not an in-process substitute

Source/API evidence at the exact pin:

- `integration.ts`, `connection.resolve`: five-minute expiry margin, native lock,
  reread after acquisition, native refresh timeout and Credential persistence.
- `credential.ts`, `lock`: the pending fiber map is only local deduplication;
  `EffectFlock.withLock("credential-refresh:" + id)` wraps the operation.
- `util/src/effect-flock.ts`: atomic mkdir under
  `Global.state/locks/SHA1(key).lock` (`Hash.fast` is createHash("sha1")), exclusive
  metadata/heartbeat,
  owner-token checked release and stale-breaker recovery. Same DB with a
  different state root does **not** serialize outside refresh.
- `database/database.ts`: default Database.node is in-memory; the helper explicitly
  replaces it with Database.configured({path}), without changing vendor code.
- OpenAIPlugin and ChatGPTPlugin own different auth registrations/routing. Their
  OAuth factories are not independently exported. The fixed, reviewed plugin
  prefix is run only through registration, then a checked sentinel stops it
  **before** credential load, migrations, config/discovery or session hooks.
  AppProcess is explicitly replaced by deny-only operations. Updating the pin
  requires reviewing this prefix; no arbitrary plugin loader is started.

`fixture.ts` runs separate worker and outside official-core resolver processes
against the same native DB/state. A fake one-use refresh is held by an explicit
handshake until the outside process actually receives native mkdir **EEXIST**.
Its FS wrapper only observes the real error, preserving the implementation.
Releasing refresh proves native reread/persistence, one consumed rotating token,
unchanged unrelated credential and fresh subsequent-process visibility, for all
three OAuth methods. A second case for each method cancels the first request and
closes the worker while refresh is held; the native transaction still persists
once and the outside process sees the rotated winner. Processes finish loading
and signal readiness before the held transaction begins. No sleep/deadline
assertion or token snapshot is used. Additional assertions cover method rejection, model/body limits, mutable request
snapshot, response cap, concurrency, cancellation and stored selected native keys.

## Runtime evidence and remaining production gate

The R1 opt-in tests run actual resource-bounded systemd services against newly
generated private fake native databases and private-CA loopback TLS, with real
official credential selection/refresh and streaming. They independently read all
four kernel limits and actual Bun membership, check new guest preparation,
refuse forged/copied handles and fixture-as-production artifacts, and verify
whole-group populated=0 after close/cancel, control-client/model-channel death,
and controller SIGKILL/pidfd lease loss. Native Anthropic key coverage exercises
the exact beta query, native key injection and zero OAuth refreshes.
Synchronization uses streams, pidfds and cgroup.events, not sleeps or speed tests.
The separate Nix `.fixture` output has `runtime.kind=fixture`, fixed fake-root
validation and a localhost TLS remapper; production never imports that remapper
or accepts a URL/CA fixture configuration. Parent full-session tests may supply
the trusted TLS server's scripted native tool SSE. It is never public tools binding.

`native-fixture.ts` runs the pinned real official `--standalone` CLI outside
first, recording a real native host transcript sentinel, then the private guest
CLI through private-CA TLS + host worker. The guest uses only the helper-created
placeholder credential. OAuth uses native zstd/SSE. Assertions check actual
provider routing, selected auth injection, one native rotating refresh, streamed
completion, rejected project plugin discovery, and that guest inference/DB do not
contain the host transcript, unrelated secret or host rotated refresh. Dedicated
worker subprocess checks poison BASH_ENV/Bun/Node startup variables and project
bunfig preloads, refusal of a valid route with the wrong scoped binding, and
independent restart ID/method mismatch rejection. No native
stdout/stderr or DB content is echoed. Native metadata/title calls may add an
extra inference request; the test requires observed inference, not a timing/count
assumption about these auxiliary requests.

The native CLI proofs below are **disconnected diagnostic namespaces**, not full seccomp/cgroup/private
PTY/anonymous-pipe acceptance. They mount the entire Nix store read-only for
source/runtime diagnostics; production must not do that. Full pipeline/tool/resume
acceptance and approved real operator setup remain outside this helper gate.

On this host, both tested Nix bubblewrap 0.13.1 and 0.11.0 fail before startup:
`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`. The distribution
`/usr/bin/bwrap` 0.11.1 succeeds with the same isolation options. Parent verification
identified the distribution AppArmor integration and approved the global AGENTS
security-integration exception. No host security configuration was modified. The
packaged diagnostic now explicitly requires that native root-owned regular helper
with SHA256 `523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6`,
recorded in `native-bwrap.json`; it checks identity/hash before launch and has
**no fallback**. Root package doctor validates this same prerequisite. A changed
helper requires operator revalidation, not disabled network/AppArmor isolation.

## Verified helper snapshot

On this Linux host, the complete opt-in suite passed **15 tests / 160 assertions,
zero skips**, including all five actual official CLI modes, native crossprocess
one-use refresh/canceled-refresh persistence, and four actual R1 unit cases.
A separate R1-only run passed four tests / 63 assertions. Strict helper/test
TypeScript and Python syntax checks passed. Snapshot artifacts:

- production: `/nix/store/d3ly5mv1lw3qm17nv3aiapjrkyfjnz3f-agent-safe-opencode-auth-2.2.5`;
- fixture only: `/nix/store/w6wxxm43p8q4v1hhdg6ppwks64mkd30p-agent-safe-opencode-auth-2.2.5-fixture`.

No actual host credentials/configuration, login, real refresh, or paid model
request was used. This is **not** the full root/session/tool/approval/PTY/resume
acceptance receipt. The explicit metadata-only preparation contract is implemented, but no approval
has been performed against a real account during development. HOME alone cannot
attest the outside CLI's XDG/DB/state overrides; never auto-generate an approval
marker or open/migrate a real DB to probe readiness.
Production readiness must remain false until explicit operator setup and the
separate complete pipeline proof. Test-only fixture outputs need their own
session-local GC root retained through worker/unit cleanup; production closure
references do not root the fixture output.

## Reproduce

Build the helper using the repo's locked Bun 1.4.4 input, or independently:

```sh
nix build --impure --no-link --print-out-paths --expr '
 let f = builtins.getFlake "github:NixOS/nixpkgs/c555305170f8bdcc9d420912c04cdf3d6d61d08c";
     pkgs = import f { system = "x86_64-linux"; };
 in import ./nix/packages/agent-safe/opencode-auth.nix { inherit pkgs; bun = pkgs.bun; }'

AGENT_SAFE_TEST_OPENCODE_AUTH_FIXTURE=HELPER/bin/agent-safe-opencode-auth-fixture \
AGENT_SAFE_TEST_OPENCODE_AUTH_NATIVE_FIXTURE=HELPER/bin/agent-safe-opencode-auth-native-fixture \
AGENT_SAFE_TEST_OPENCODE_AUTH_FIXTURE_ROOT=FIXTURE_OUTPUT \
AGENT_SAFE_TEST_OPENCODE_AUTH_HOST_TOOLS=HOST_PACKAGE/share/agent-safe/host-tools.json \
  bun test --timeout 0 test/agent-safe-opencode-auth.test.ts
```

Runtime tests are explicitly skipped without their fixture variables;
protocol-only success is not native evidence. Where the packaged bwrap is blocked,
run the **same packaged native-fixture.ts** with the documented disconnected
bwrap mount/env options and approved distro bwrap; do not run with real HOME,
credentials or general network access. Build receipt/test counts are reported to
the manager separately after the final snapshot is verified.
