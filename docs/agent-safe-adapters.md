# Linux client adapters: real-binary evidence, not a release gate

**Step 5 is not complete.** The three pinned clients pass the adapter-only local
mock protocol/tool/resume suite. This does not prove namespaces, immutable mounts,
cgroups, restricted networking, native OAuth parity, or exhaustive customization
isolation. OpenCode native auth is still blocked by credential/session SQLite
coupling. Do not mount or copy a host OpenCode database to make it work.

## Owned files / integration API

- `scripts/agent-safe/adapters/index.ts`: typed plans and persisted association.
- `scripts/agent-safe/adapters/mock-harness.ts`: fake-credential Anthropic upstream
  driving the **actual binary**, not a fake client implementation.
- `scripts/agent-safe/adapters/discovery-fixtures.ts`: shared malicious-discovery
  fixtures, reused by the standalone harness and available for backend acceptance.
- `test/agent-safe-adapters.test.ts`: contract tests and explicit opt-in native tests.

For step 8 reuse, `mock-harness.ts` exports `streamMessage(model, block): Response`
(the deterministic Anthropic SSE fixture) and re-exports
`plantDiscoverySentinels({ locations, marker, poison, endpoint }): void` from
`discovery-fixtures.ts`. `locations` are host fixture directories whose absolute
paths must also be valid inside the guest. Set `marker` to a guest-visible writable
path; an inaccessible host marker is not non-execution evidence. MCP fixtures use
`/bin/sh`: confirm its presence with a positive control in the actual boundary.
`endpoint` is the fixture upstream base URL, never a live provider URL.

`AdapterInput` takes trusted `client`, absolute `binary`, canonical `cwd`, private
`root`, audited closure `path`, auth-selected `provider` and exact `model`.
Pi accepts Anthropic or OpenAI Codex selection; Claude and OpenCode currently
accept Anthropic only. Selection is not an assertion that native authentication
works: auth t68 must supply compatible native storage/refresh/transport separately.
No credentials or arbitrary environment/configuration are accepted here.

1. `createAssociation(input)` allocates a fresh wrapper UUID and native identity.
   `nativeID` is Pi's absolute filename (other clients' resume IDs);
   `nativeConversationID` is the protected expected conversation ID. For Pi it is
   the preallocated wrapper UUID, **not an ID trusted from a writable transcript**.
   Before first launch, call `initializePiSession(association, hostStateDirectory?)`:
   it exclusively (`wx`, 0600) creates the pinned Pi v3 JSONL header with this ID,
   version, cwd and timestamp. It never overwrites an existing transcript.
   Pi 1.10.0's real binary loads and preserves it through `--session ABSOLUTE_FILE`.
   The native `--session-id` cannot be combined with `--session`.
2. `saveAssociation(hostFilename, association)` writes once, mode 0600 (`wx`). Keep
   this host-owned file outside all client writable mounts. The parent owns trusted
   parent-directory checks, atomic lifecycle/policy persistence and authorization.
3. `planAdapter(association, resume, prompt?, hostStateDirectory?)` returns
   `command`, replacement `env`, `cwd`, `readonlyFiles`, `readonlyDirectories`,
   `writableDirectories`, an `auth` location requirement, and explicit `blockers`.
   No process, sandbox, resource controller or auth helper is started by this API.
4. Before executing any command, run the supplied binary's `--version` under the
   same private configuration/environment and pass stdout to `versionGate`.
   Accepted outputs are exactly `1.10.0`, `2.1.232 (Claude Code)`, and
   `opencode v2.2.5` (surrounding whitespace allowed). Packaging manifest/closure
   validation remains mandatory; version output alone is not binary provenance.
5. On restart, `loadAssociation(hostFilename)` validates schema/version/config
   digest and identity shape. `planAdapter(..., true, ...)` calls `verifySession`
   before returning any resume command. Do not rebuild an association from CLI
   resume input, pick a recent transcript, or call the creation path on restart.

For the Linux runner, use guest `root=/agent-safe`. Materialize generated files
under host `state/config`, mapped RO to `/agent-safe/config`; map host `state/data`
RW to `/agent-safe/state`. Supply that **host** `state/data` as
`hostStateDirectory` for resume existence checks. It defaults to `root/state` for
adapter-only fixtures. HOME is `/agent-safe/config/home`, **readonly**, not a
writable legacy configuration search root. XDG config is also readonly; only
transcripts/data/state/cache are writable. The parent must create empty config
and home directories, rematerialize only the persisted trusted config, and enforce
mount modes; chmod or a returned array is not enforcement. Do not bind an entire
host state directory or any host managed configuration into the namespace.

The environment is a replacement, not `{ ...process.env }`. Adapter variables:

- Shared: `HOME`, `PATH`, `LANG`, `TERM`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`,
  `XDG_STATE_HOME`, `XDG_CACHE_HOME`.
- Pi: `PI_CODING_AGENT_DIR`, `PI_OFFLINE`.
- Claude: `CLAUDE_CONFIG_DIR`, `DISABLE_AUTOUPDATER`,
  `DISABLE_INSTALLATION_CHECKS`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.
- OpenCode: `OPENCODE_CONFIG`, `OPENCODE_DISABLE_PROJECT_CONFIG`,
  `OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_MODELS_FETCH`,
  `OPENCODE_DISABLE_FILEWATCHER`, `OPENCODE_DISABLE_FFF`.

Auth integration must narrowly add only separately validated auth/transport
bindings; never merge host environment wholesale. `auth.directory` is a
requirement for auth integration, **not permission to mount a host directory**.
Pi's immutable agent directory needs auth t68's narrow symlink/lock arrangement;
Claude's private config root also contains writable native state. OpenCode's
location denotes the private database directory, never an approved host import.

## Per-client behavior

| Client | Creation / exact resume | Discovery controls tested with real binary |
| --- | --- | --- |
| Pi 1.10.0 | Launcher-initialized v3 header; absolute `--session <root/state/pi/wrapperUUID.jsonl>` for both; header type/version/**id**/cwd verified against protected association before resume | Private `--agent-dir`; offline; no extensions/MCP/skills/prompt templates/themes/context files/approval; explicit system prompt; synthetic empty packages/resources, models, SYSTEM and APPEND_SYSTEM files |
| Claude 2.1.232 | Fresh `--session-id UUID`; restart `--resume UUID`; exact private transcript filename and first sessionId/cwd metadata record verified using a bounded prefix scanner | `--safe-mode` (never `--bare`), empty setting sources, explicit settings and strict empty MCP, disabled slash commands, no Chrome, explicit instructions |
| OpenCode 2.2.5 | Fresh generated `ses_…`; restart same `--session ID` **only after private SQLite `session_v2` ID+directory existence check** | Mandatory `--standalone`, private RO HOME/XDG config, disabled project/Claude discovery/model fetch/watchers/FFF, fixed provider/model and native Anthropic package, updates/share/warming/LSP/formatter disabled |

Pi still calls its package resolver even when extension loading is disabled:
that is why empty **immutable** global settings plus `--no-approve` matter.
The runtime fixtures cover direct and ancestor `.pi/settings.json` local package
and extension sentinels, `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md`, not just the
names of flags. Global SYSTEM and APPEND_SYSTEM are synthetic trusted files;
the explicit command-line system prompt supplies request-access instructions.
No project instructions should appear at the upstream. Do not replace this with
an assumption that `--no-context-files` alone suppresses every system source.

Pi and Claude metadata readers accept only nonsymlink regular files and scan at
most 64 KiB with bounded buffers, closing the descriptor on all paths. Pi validates
the first JSONL header. Claude skips bounded valid records without identity until
the first record containing sessionId and cwd; it never loads the whole transcript.
Malformed JSON/UTF-8, invalid record shapes, missing metadata, oversized prefixes
and mismatched identity fail explicitly. A large transcript with early valid
metadata remains resumable. Actual pinned tests confirm the bound accommodates
Claude's native metadata prefix; fixtures cover oversized/malformed/missing
metadata and a same-cwd mismatched ID. Session files stay writable native data,
not authoritative launcher identity.

Claude safe mode deliberately retains admin-managed policy. The Linux boundary
must exclude host managed configuration (including `/etc/claude-code`). Native
OAuth must remain usable; bare mode is not an acceptable substitute. Writable
private `settings.json` containing a command helper and startup hook is planted
before restart and remains ineffective in the tested safe-mode invocation.

OpenCode also discovers `/etc/opencode` managed configuration: omit it from the
namespace. Global private configuration and HOME must remain RO across restarts.
The native `@ai-sdk/anthropic` route is pinned in synthetic config; arbitrary
provider/package adapters are not forwarded from the workspace. The mock uses an
explicit model definition because the disabled fetched model catalog need not
contain the selected older model. Native session state stays in a new private DB.

`request_access --help` is described in launch/session-visible system instructions
(and OpenCode's synthetic global AGENTS file). It uses the ordinary shell; no MCP
server is required. The parent supplies the actual request-only executable and
host approval implementation. This suite asserts instruction visibility upstream;
it does not pretend to implement or validate the approval broker.

The inspected v2.2.5 source has native refresh/locking in
`packages/core/src/integration.ts` (`connection.resolve`, `credentials.lock`).
However, `packages/protocol/src/groups/credential.ts` exposes a list endpoint
that returns **every credential including secret values**, not a narrow native
resolve/refresh operation. This is not an acceptable sandbox API. Auth t68 reports
that native separation needs an upstream narrow interface or a separately audited
trusted host embedding; the adapter must remain blocked instead of using a broad
host-service proxy, importing the DB, or silently requiring a new API key.

## Actual packaged artifacts tested

Packaging t66 supplied these successfully built official release artifacts;
`nix/packages/agent-safe/clients.nix` records upstream URLs and hashes:

```text
/nix/store/xrqixxn9waq74wy134fr171m3nj461lg-agent-safe-pi-1.10.0/bin/pi
/nix/store/f7pmzkwhydfd5x1rbwzn94p1f9x92f39-agent-safe-claude-2.1.232/bin/claude
/nix/store/av87395qvhvbbwiqcx8clvs8a1x74zzs-agent-safe-opencode-2.2.5/bin/opencode
```

Pi's earlier `cwf00…` output was an unsuccessful build missing libxcb, not the
validated artifact. Installed Pi 1.5.2 is not used as an adapter proof.

## Reproduce

The ordinary suite intentionally skips real-client tests unless every desired
binary is explicitly supplied; it never discovers host clients or credentials.

```sh
/home/firesquid/.nix-profile/bin/bun test test/agent-safe-adapters.test.ts

AGENT_SAFE_TEST_PI_BINARY=/nix/store/xrqixxn9waq74wy134fr171m3nj461lg-agent-safe-pi-1.10.0/bin/pi \
AGENT_SAFE_TEST_CLAUDE_BINARY=/nix/store/f7pmzkwhydfd5x1rbwzn94p1f9x92f39-agent-safe-claude-2.1.232/bin/claude \
AGENT_SAFE_TEST_OPENCODE_BINARY=/nix/store/av87395qvhvbbwiqcx8clvs8a1x74zzs-agent-safe-opencode-2.2.5/bin/opencode \
/home/firesquid/.nix-profile/bin/bun test test/agent-safe-adapters.test.ts

/home/firesquid/.nix-profile/bin/tsc --noEmit --target esnext --module preserve \
  --moduleResolution bundler --types bun --skipLibCheck --strict \
  scripts/agent-safe/adapters/index.ts scripts/agent-safe/adapters/mock-harness.ts \
  test/agent-safe-adapters.test.ts
```

For a JSON receipt, run
`bun scripts/agent-safe/adapters/mock-harness.ts CLIENT ABSOLUTE_PINNED_BINARY`.
The fixture always cleans its temporary private home, transcripts, DB and HTTP
listener. No existing credentials, auth status commands or host transcripts are
read. Only obviously fake fixture keys are supplied. No real provider is called.

### Recorded results

- Contract-only suite after metadata hardening: **11 pass, 3 explicit opt-in skips**, 87 assertions.
- All three explicit pinned binaries after hardening: **14 pass, 0 skip, 0 fail**, 96 assertions.
- Strict targeted TypeScript check: **pass**; scoped `git diff --check`: **pass**.
- Codehygiene 0.5.0 ran with the existing Nix NumPy environment
  `/nix/store/2mvmap7lwqrjx3ay5m57bfj5willn46q-python3-3.13.12-env/bin/python3`.
  Formatting feedback was applied. Five remaining warnings concern fixed native
  variable names/diagnostic or fixture strings/layout, not swallowed errors.
  Its advertised 0.8.0 update was not installed.
- Individual real receipts before final combined run:
  - Pi: 6 mock requests; native `write`, `read`, `bash`; exact resume true.
  - Claude: 9 requests, of which 3 `HEAD /api/hello` were deliberately rejected;
    native `Write`, `Read`, `Bash`; exact resume true.
  - OpenCode: 8 requests including internal title generation; native `write`,
    `read`, `shell`; exact resume true.

The server emits deterministic Anthropic SSE start/delta/stop/tool-use events.
Native clients create a file, read it back (the mock verifies the native read
result arrives upstream), execute the native shell tool to create a second proof
file, then receive a conversation-specific marker. A **real newer decoy session**
is created. After loading the saved wrapper association, resume must send the
original marker and not the decoy marker. For Pi, the actual same-cwd decoy
transcript is also copied over the target file: preflight must reject its different
header ID before any client command is returned; restoring the original allows
exact resume. The real client is checked against the preallocated header ID, not
merely its filename. No wall-clock sleeps or timing success
assertions are used. Internal title requests are handled without advancing the
explicit tool sequence.

Nested cwd and both ancestors contain instruction, extension, local package,
skill, custom-command, hook/helper, MCP, plugin and model-redirection fixtures.
No executable marker file appears; no instruction sentinel or discovered MCP tool
reaches upstream; the endpoint cannot be redirected by workspace config. This is
finite headless fixture evidence, not proof of all interactive discovery paths.
The suite does not trace all syscalls/network attempts. Download/update controls
still require acceptance through the actual denied-network namespace, including
positive-control sentinels and native interactive startup where relevant.

**All receipts say `namespace: false`.** Fake-key HTTP loopback fixture overrides
are test-only and are not the production auth/network interface. They do not
validate the TLS relay, OAuth refresh/locking, external-network denial, cgroups,
TTY lifecycle, immutable mount enforcement, or sandbox safety. Parent step 8 must
repeat native tools/resume/sentinels under the actual backend with auth t68's
supported transport. OpenCode native credential separation remains a hard gate.
