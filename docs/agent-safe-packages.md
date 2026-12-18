# agent-safe packages and runtime resolver (Linux)

## Production integration packaging update

### Current authorized-extension checkpoint (not release-ready)

The full host package and all standalone exports built at
`/nix/store/a5cx137bjkqzayh66a71bi0x7qy0bk9l-agent-safe`; both Nix unit/policy
checks built too. The independent opt-in suite is **8 pass / 320 assertions**.
It verifies the complete production worker manifest and actual Nix closure
membership of its five referenced artifacts, plus all actual client/profile/
complete-closure/GC-root audits, real gh and unselected-client denials, mutable
overlay rejection, selected-only Git, malicious preload/re-exec cases and both
proxy-clean local wrappers.

Standalone artifacts:

- Authfs: `/nix/store/zkff8l8bvnpc2ksjdz2plirb9ndbfhyy-agent-safe-authfs`.
- Production OpenCode worker: `/nix/store/3jypszkb0g40x0glza32fqqqvda8dzja-agent-safe-opencode-auth-2.2.5`.
- Optional gh/Git remote: `/nix/store/m895pq0h14acrz98b5kf4xks3y3bw9g2-agent-safe-scoped-github`.

An earlier checkpoint correctly failed for the missing R1 worker manifest; its
owner then generated the real production metadata. No assertion was removed,
placeholder inserted or fallback enabled. Final shared transport canonicalization
was independently tested in this exact frozen guest build snapshot: **34 tests /
264 assertions** (canonical JSON/content-type/post-serialization limits plus the
previous OAuth cross-authority, FIFO and descriptor regressions). No host-only
`native-forwarder.ts` was added to the guest whitelist. These are packaging/closure proofs,
not the manager's combined native acceptance. Component owners and the parent
subsequently verified worker R1/native methods (15/160), authfs (15/67), Linux
transport (29/105), approvals (53/274), and GitHub (143/655). Those component
receipts do not establish full Root/native composition. The approved ENV route
is enabled only for Pi/Claude Anthropic; stored-auth, OpenCode and GitHub readiness
remain gated. This checkpoint includes the synthetic Claude onboarding initializer,
its host initialization call, the pure shared placeholder and Responses-abort fix.
The exact relocated build snapshot passes **34 tests / 264 assertions**:
semantic SSE completion followed by client cancellation drains bounded HTTP EOF
before allowing the next operation, without reconnecting or buffering the stream.
The public placeholder literal lives in already approved `auth/transport.ts`;
the host-only environment signer must not enter the guest whitelist.
Recorded hashes identify captured bytes, not a release-ready claim.

This host checkpoint also captures the approved GitHub EOF lifecycle fix. Its
guest bundle is byte-identical to the preceding `pmm6hz...` checkpoint, with the
same 14 helper roots, resolver and host-tools metadata.

Independent base native-core acceptance using that helper passes on `pmm6hz...`:
**Pi, Claude and OpenCode: 3 pass / 0 fail**, with actual tools, denied out-of-scope
access, discovery sentinels, namespaces/cgroups and exact conversation resume.
These generated-fixture tests do not claim native credentials, approval restart,
GitHub or retained-six-pipe integration; those remain the manager's matrix.
The Root owner also reports actual Pi and Claude TUI acceptance on `pmm6hz...`:
real controller/registry, approval restart with exact native history, normal user
continuation and exit 0, descendant reaping and private host GC-root cleanup.
Those use generated fake ENV credentials and trusted fetch mocks, not live accounts.
The earlier resolver baseline below predates these authorized extensions.

The stable profile/client package source remains the existing locked official
NixOS/nixpkgs input. Host TLS tools and guest bootstrap instead use **Bun 1.4.4**
from the separately locked official `NixOS/nixpkgs` desktop input, revision
`c555305170f8bdcc9d420912c04cdf3d6d61d08c`, NAR hash
`sha256-P2MPChVGraSc3Lt8RCUpTwu07reSinLxqmVV/rzq2io=`. Its provenance is
`helperBunOrigin`, separate from `resolverOrigin`; no stable profile pin changed.
The resolver's explicit pinned nixpkgs import also sets `overlays = []` and an
explicit `config` attribute set. Even with `--impure` (needed for rooted existing
store paths), it cannot discover account `~/.config/nixpkgs/overlays.nix`.
An actual-Nix fake-home regression places `builtins.abort` in that file: the
unguarded positive-control import aborts, the old resolver reproduced the failure,
and the hardened resolver builds and roots its selected profile successfully.
This changes no profile source revision or caller API.

Bun 1.3.3's TLS behavior is not a supported fallback. This revision builds Bun at
`/nix/store/bgip03q613kv21hdvc81xgir5w2ldg7b-bun-1.4.4/bin/bun` with this flake's
package configuration (the independently verified `0gk371...` output is also 1.4.4).

### Packaging handoff: rebuild and retained test roots

The temporary regular-file snapshot is `/tmp/agent-safe-packaging-hi9v2hlb`;
`/tmp/agent-safe-packaging-source` records that directory. Refresh with
`python3 /tmp/agent-safe-refresh-snapshot.py`, then:

```sh
export PATH=/nix/var/nix/profiles/default/bin:$PATH
source=$(</tmp/agent-safe-packaging-source)
nix build "path:$source#agent-safe" \
  "path:$source#checks.x86_64-linux.agent-safe-packages" \
  "path:$source#checks.x86_64-linux.agent-safe-policy" \
  --no-link --print-out-paths
AGENT_SAFE_TEST_RESOLVER=/nix/store/a5cx137bjkqzayh66a71bi0x7qy0bk9l-agent-safe/bin/agent-safe-resolve \
  /nix/store/bgip03q613kv21hdvc81xgir5w2ldg7b-bun-1.4.4/bin/bun test --timeout 0 test/agent-safe-packages.test.ts
```

The refresh script copies Git tracked/untracked nonignored regular files and
symlinks, skipping the unrelated checkout socket. It does not delete stale
snapshot files: remove the destination and recreate it before refreshing if
source files were deleted. These temporary files are test inputs, never persistent
flake dependency pins. Build logs are `/tmp/agent-safe-host-gh-eof-{build.out,build.err,tests.out}`.

Current retained roots and fixtures:

- `/tmp/agent-safe-gh-eof-host-root` → current `a5cx137...` host package.
- `/tmp/agent-safe-gh-eof-helper-root` → `/nix/store/ilysbrdnd84hmwyr1zgscl657qqv234z-agent-safe-helper-metadata`.
- `/tmp/agent-safe-session-helper-gh-eof.json`: helper metadata plus that `gcRoot`.
- `/tmp/agent-safe-sse-host-root`, `/tmp/agent-safe-sse-helper-root`,
  `/tmp/agent-safe-session-helper-sse.json`: previous `pmm6hz...` checkpoint,
  retained for active matrix tests. Earlier `frozen` and `canonical` roots remain
  for consumers holding those fixtures; remove only after their tests finish.

Repair a missing anchor with `nix-store --add-root PATH --indirect --realise TARGET`.
For a new package, read `share/agent-safe/runtime-options.json`, root its
`helperRoot` (the metadata derivation), copy `helperRoot/helper.json` into a test
fixture, and add `gcRoot` pointing to that anchor. Verify the anchor's resolved
target occurs in `storePaths`; do not root the integration binary instead.
Session tests must use the **host package's** `bin/agent-safe-resolve`, not the
standalone resolver output: they read adjacent `share/agent-safe/host-tools.json`.
All packaging-owned build/test terminals were collected and removed; these roots
are intentionally retained for the parent/runtime tests.

### Minimal guest outputs and resolver API

Linux exports `agent-safe-integration` and optional `agent-safe-scoped-github`.
`integration.nix` copies individual source files into a temporary build tree,
then bundles guest-only entrypoints without sourcemaps. It does **not** reference
or copy the whole host source tree into the guest runtime:

- `session/guest.ts` (session owner) reads only fixed
  `/agent-safe/config/launch.json`; TLS CA path is fixed
  `/agent-safe/config/ca.pem`. Trusted launcher config supplies
  `{client,argv,env,cwd,key,cert,policy,access?,github?}`. Its fixed executable is
  `integrationRoot/bin/agent-safe-guest`; callers pass no entry/script/config flags.
- Auth `bootstrap.ts`, `pipe-transport.ts`, `tls-relay.ts`, `transport.ts` and
  the adapter version gate. Its current adapter import also requires the single
  pure `opencode-auth/protocol.ts` (constants/validation only, no imports), not
  the host worker, SDK, database or 2.1 GiB dependency tree. Bootstrap retains
  anonymous operation descriptors;
  native subprocesses receive only standard I/O, not raw operation descriptors.
  Early `hardenBootstrapProcess()` uses existing `bun:ffi`/libc to set and verify
  Linux `PR_SET_DUMPABLE=0` before even the version probe. The auth owner verified
  a private-PID-namespace positive control: an unhardened descendant reopens six
  retained FIFO objects, while the hardened case cannot reopen them through any
  visible `/proc/PID/fd`, including PID 1. Full three-client composition remains
  a separate acceptance gate; FD opacity is not approval authority.
- Optional trusted GitHub lane: only `github/{relay,request,worker-protocol,parser,streams}.ts`.
  Broker/budget imports are type-only and erased; no host routes, GraphQL, service,
  credentials or worker are copied. Its bounded large Git payload lane does not
  widen the separate 16 KiB file-access protocol. Optional native wrappers retain
  their existing four-file whitelist.
- Approvals `request_access.ts`, `display.ts`, `relay.ts` only, **not** the host
  approval engine, descriptor workers, persistence or capability authority.
- `integrationRoot/lib` has exactly `guest.js` and `request_access.js`.
  Both wrappers disable `.env` loading and use immutable empty Bun config, so
  project `bunfig.toml` preload code cannot execute before trusted bootstrap.
  Separate `helperRoot/bin` contains only `request_access`, never the bootstrap
  or host resolver. PATH adds this helper directory plus the selected profile
  and client bins; it never adds host tool bins or ambient PATH.

The packaged resolver defaults to this fixed integration. Immutable resolver
configuration supplies its roots; callers cannot pass arbitrary helper/store
paths. Rooted runtime metadata now includes `integrationRoot`, `helperRoot`,
`helperBinary`, `helperBun`, `helperBunOrigin`. `builtins.storePath` restores Nix
string context after decoding immutable configuration: simply writing JSON store
path strings does **not** reliably retain their references. Real integration tests
assert all helper/Bun roots occur in the actual metadata's recursive closure.

`agent-safe-resolve --github` additionally includes the **fixed** optional scoped
wrapper root and records `githubRoot` / `githubBinary`. No flag accepts a path.
Only that exact root's `bin/gh` is exempt from the executable-name audit; a real
`gh` package, hidden wrapper target or another bundled `gh` still fails even when
this option is enabled. Without the flag, the scoped wrapper is not in the guest
closure. It bundles only `github/guest.ts`, `git-remote.ts`, `parser.ts` and `streams.ts`,
never host credentials, GraphQL, Git or the real gh. The optional output also
installs fixed `git-remote-agent-safe`, with the same no-env-file/immutable-config
Bun startup flags. Both local-only wrappers clear all six upper/lowercase proxy
variables and Bun/Node loader options before Bun starts, then bind NO_PROXY to
127.0.0.1; they cannot inherit the native model-relay proxy cache. Tests exercise
both installed wrappers against a direct loopback broker with a competing model
proxy and malicious project preload. Immutable metadata records
`githubGitRemoteBinary`; resolver
stdout additionally records `githubGitBinary`, discovered **only** as `bin/git`
in explicitly selected profile roots and validated against the audited closure.
It is null when that profile lacks Git, even if another dependency happens to
contain it. The launcher alone sets `AGENT_SAFE_GIT_BIN` from this field plus the
fixed session/repository/request-channel bindings. No Git is implicitly added;
the remote helper must explain that a Git-containing profile is needed while
the supported `gh` subset remains usable. Both standard and enabled complete closures are
rooted and audited before any manifest is returned. Profiles may still explicitly
select Git; it is not an implicit integration dependency.

### Required native Linux security helper (explicit exception)

On this release host, `kernel.apparmor_restrict_unprivileged_userns=1`. Actual
empty user/network namespace probes fail with `RTM_NEWADDR: Operation not
permitted` for **both** stable Nix Bubblewrap 0.11.0 and locked desktop Nix
Bubblewrap 0.11.1. Native `/usr/bin/bwrap` 0.11.1 succeeds with the same namespace,
capability-drop and user-namespace-disable flags. This establishes an executable
path/security-policy integration constraint, not just a version difference.
The manager separately verified the full 19 backend tests using this native path.

Host tools therefore explicitly require `/usr/bin/bwrap`, with no fallback,
AppArmor change, root setup, netns opt-out or degraded run. `nativeBwrap` metadata
records root ownership, mode `0755`, supported release-host platform
`x86_64-linux`, version `bubblewrap 0.11.1`, SHA256
`523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6`, and the reason.
Doctor must check integrity and actual namespace/loopback capabilities, not merely
`--version`. A distro update or different host requires explicit revalidation;
this is a distribution-owned kernel/security helper, not a mutable application
install or a local flake dependency. The guest closure never includes Bubblewrap.

### Static host entrypoint

The launcher executes installed `entry.ts`, which imports `cli.runCLI` and
`host-ui/runtime.createRuntime`. Nix generates a static `packaged.ts` object
`{resolverBinary,hostToolsPath,helperRoot}`; no public flags or environment paths
select code or tools. The identical object is installed as
`share/agent-safe/runtime-options.json` for explicit integration fixtures; the
production entry does not accept caller-supplied metadata. Host `.env` loading, project Bun config, runtime package auto-installation and
macros are disabled. `BUN_OPTIONS`, `NODE_OPTIONS` and `NODE_PATH` are cleared.
An immutable empty tsconfig is passed explicitly so the launch cwd cannot redirect
host bare imports through project TypeScript paths. Installed-package tests also
reject caller `--preload`/`--eval` arguments without executing their code.
`helperRoot` here denotes a **helper metadata derivation**, not the identically
named request-bin field in the runtime resolver manifest. Its `helper.json` has
`{binary,root,binRoot,bun,bunfig,bunOrigin,storePaths}`; `root` is the guest core output,
`binRoot` the request-only helper output, and `storePaths` the exact recursive
union generated by Nix `closureInfo`, plus the metadata output's own anchor,
added from `$out` at build time. Thus querying that anchor's actual recursive
closure exactly matches `storePaths`; a GC root to metadata cannot be used with
a list omitting the metadata output itself. `bunfig` is the exact immutable empty
Bun config referenced by the wrappers; trusted doctor/fixture raw-Bun probes must
use both `--no-env-file` and `--config=PATH`. Keeping metadata separate avoids a
self-referential closure manifest. Session launches use the resolver's actual
GC-rooted complete manifest, not an arbitrary union of host paths.

Host-tools metadata additionally records `clients.CLIENT =
{version,binary,root,origin}`, `resolverOrigin`, `system`, `helperBunOrigin` and
`nativeBwrap`; inspection need not create sessions/GC roots to report official
artifact identities. Runtime factory/native launch and host approval registry are
separately owned gates; static packaging does not declare them supported.

Standalone optional-extension verification (before final host-producer freeze):
resolver `/nix/store/q7bbfnkyy1v8bbw696vyd28543bajbjs-agent-safe-resolve/bin/agent-safe-resolve`
and optional package
`/nix/store/m895pq0h14acrz98b5kf4xks3y3bw9g2-agent-safe-scoped-github` built successfully.
Actual Nix resolution with `--github` and `[]` reports no Git; `["git"]` reports
only the selected stable Git 2.51.2 executable. Installed `gh repo view` and
`git-remote-agent-safe` `list` each posted to a controlled loopback broker while
all proxy variables pointed at a separate competing relay and project preload /
loader options were malicious: **2 direct requests, 0 proxy requests, 0 preload
execution**. The optional package's complete 12-root closure contains no real
Git/gh, Python or host worker. This is wrapper/manifest proof, not live GitHub
authorization or native client acceptance. Full combined host-worker packaging
remains subject to their separately requested source freeze.

### Host-only native-auth filesystem helper

Linux additionally exports `agent-safe-authfs`, importing the independently owned
`authfs.nix` with the same locked stable package set. `host-tools.json` records
`authfs` as its exact immutable `bin/agent-safe-authfs`; `authfsOrigin` records the
stable official nixpkgs origin and SHA256 of the packaged `daemon.py` / `store.py`.
The daemon packages only those source files, isolated Python with pyfuse3/trio,
and a clean environment. Native producer composition/teardown belongs to the
session/runtime owners; merely packaging the binary does not enable native auth.
It is never a guest integration/runtime reference, and the helper-closure tests
explicitly reject authfs/Python dependencies. No FUSE device permissions or host
configuration are modified by this package.

### Host-only OpenCode auth worker

On x86_64-linux, the host package additionally records immutable
`opencodeAuthWorker` (fixed no-arguments production executable),
`opencodeAuthRuntime` (fixed `share/agent-safe-opencode-auth/runtime.json`) and
`opencodeAuthOrigin`, and exports standalone `agent-safe-opencode-auth-worker`.
The bounded producer factory accepts only the production runtime manifest:
schema 1, `kind: "production"`, exact Bun/bunfig/worker/bootstrap/controller paths.
The manifest's controller path must name that package's
`lib/opencode-auth/controller.ts` for provenance verification only: **never execute
or dynamically import a module path from JSON**. Root factory and engine statically
import the same copied stdlib controller module, preserving its private readiness
brand. No public source/module or config argument may replace it. The UI controller is stdlib-only;
the SDK executes only in the independently resource-enforced worker child.
Fixture manifests must never be bound into public host tools.
It imports the independently owned `opencode-auth.nix` with locked Bun 1.4.4.
Official source: `anomalyco/opencode@9bbb8ce18c80f099e0e448775f59d965ead40a21`,
NAR hash `sha256-/a1czcXi12KWPXcESqplNdOZcjEs8gWCMO7w4nQYLkw=`; frozen workspace
node-modules FOD hash `sha256-hV75d+Zs51vB6MfZ9luH1JB6jO+tqp9RYqqYyi3zQM4=`.
Metadata also hashes the project worker/entry source. This is a large (~2.1 GiB)
**host** dependency: it never enters selected guest closures, PATH, manifest
helper roots or the optional GitHub package. No aarch64 worker dependency hash
exists yet, so that field/export is absent there; normal aarch64 agent-safe
packages still evaluate. Worker producer support and native auth acceptance
remain separate runtime gates, not enabled merely by adding an executable.

### Offline host dependencies and development tools

`dependencies.nix` fetches only the official registry tarball
`https://registry.npmjs.org/graphql/-/graphql-16.12.0.tgz`, checked against the exact
`bun.lock` SHA512 integrity:
`sha512-DKKrynuQRne0PNpEbzuEdHlYOMksHSUI8Zc9Unei5gTsMNA2/vMpoMz/yKba50pejK56qj98qM0SjYxAKi13gQ==`.
It unpacks without package-manager resolution, install hooks or network access
in the normal build. The host package copies modules into `lib/agent-safe` and
links immutable `lib/node_modules`; Python workers remain adjacent to their
TypeScript modules, preserving `import.meta.dir`. There is no mutable runtime
`node_modules` dependency or single host bundle.

The project dev shell now supplies Python with NumPy **2.3.4** and tomlkit
**0.13.3**, Bun 1.4.4 and, on Linux only, `AGENT_SAFE_TEST_CC` pointing at the pinned
Nix musl compiler's prefixed `cc`. The probe tests already supply `-static`.
Actual import, compilation of the real `linux/probe.c` with `-static -O2 -Wall
-Wextra -Werror`, static ELF inspection and execution succeeded; no
distribution compiler or global package installation is required.

### Integration verification (current branch, temporary source snapshot)

Source snapshot `/tmp/agent-safe-packaging-hi9v2hlb` contains only regular files
and symlinks selected by Git's tracked/untracked file listing; it avoids the live
checkout's unrelated socket and unstaged-file omission. It is a throwaway test
source, **not** an input or persistent dependency pin.

Latest verified full authorized package checkpoint (later source hardening still
requires a final rebuild):
`/nix/store/2lgq17v0qsfl9prd8xbc48n8s5mz8kbv-agent-safe`.
A real resolved empty-profile Pi manifest records:

```text
integrationRoot /nix/store/wriaa3dsfjwkryl75lnk9xpxhl4lxw35-agent-safe-integration
helperRoot      /nix/store/fvi6lyqrmsxs0x9j3vnd6q46pm1ghjqh-agent-safe-integration-helpers
helperBinary    integrationRoot/bin/agent-safe-guest
helperBun       /nix/store/bgip03q613kv21hdvc81xgir5w2ldg7b-bun-1.4.4/bin/bun
```

```sh
nix build path:/tmp/agent-safe-packaging-hi9v2hlb#agent-safe \
  path:/tmp/agent-safe-packaging-hi9v2hlb#checks.x86_64-linux.agent-safe-packages \
  path:/tmp/agent-safe-packaging-hi9v2hlb#checks.x86_64-linux.agent-safe-policy --no-link
AGENT_SAFE_TEST_RESOLVER=/nix/store/2lgq17v0qsfl9prd8xbc48n8s5mz8kbv-agent-safe/bin/agent-safe-resolve \
  /nix/store/bgip03q613kv21hdvc81xgir5w2ldg7b-bun-1.4.4/bin/bun test --timeout 0 test/agent-safe-packages.test.ts
nix develop path:/tmp/agent-safe-packaging-hi9v2hlb
# python3 imports numpy,tomlkit; $AGENT_SAFE_TEST_CC -static probe.c -o probe
```

Real resolver/production-artifact suite passed **8 tests / 308 assertions**, including all three real
client versions, complete exact closure readback, registered GC roots, full
profile switching, request helper help, separately pinned Bun, optional scoped
gh and real gh denial both with/without that option, immutable host GraphQL16.12,
Python worker layout and no host tool/source-tree dependency in the helper closure.
A positive control executes a malicious project Bun preload using plain Bun;
the packaged helper then suppresses the same preload. Static entry metadata JSON
matches the compiled-in options, and helper metadata's entire exact closure is
independently queried from Nix and compared. The Nix policy/CLI check passes
**88 tests / 314 assertions** (one explicit opt-in fixture skip), including a real installed
static-entry `--help`. The separate actual-doctor fixture plus CLI/policy suite
was independently run against the preceding `c02vb09...` frozen snapshot: **89 tests / 318
assertions passed**. It uses a disposable account home, reads no real credentials
and starts no native client. Actual namespace/read-only/seccomp/AF_UNIX denial,
private TCP loopback and mandatory cgroup readback pass; native session mediation
remains an explicit failed readiness gate. Reproduce with:

```sh
AGENT_SAFE_TEST_RUNTIME_PACKAGE=/nix/store/c02vb09pwbmshzn724hcggcfjb9h8r1q-agent-safe \
  /nix/store/bgip03q613kv21hdvc81xgir5w2ldg7b-bun-1.4.4/bin/bun test --timeout 0 \
  test/agent-safe-cli.test.ts test/agent-safe.test.ts
```
The guest bootstrap's own exact
closure was independently audited for each selected client (12 store paths after
adding the immutable empty Bun config,
no actual clients, gh, Git, Python, Nix resolver or systemd). Both Linux platforms
evaluate; Darwin exports remain exactly `default`, `home-manager`, `prepare-home`.
aarch64 was not built/run. Namespace/native-auth acceptance remains the session
and auth owners' separate gate, not something these package tests certify.

Final static options point to resolver
`/nix/store/3hl7xzc45jpgh45l57pkjyyz0zylhjwa-agent-safe-resolve/bin/agent-safe-resolve`,
host tools `/nix/store/1j7skgs3qcy6zq1da21qy7dxhwp0mpj2-agent-safe-host-tools.json`,
and helper metadata
`/nix/store/zxfh765pkvpra98rhc3zcfm911gkqfd4-agent-safe-helper-metadata/helper.json`.
Metadata closure has 14 exact store paths (core closure, request helper output,
and its own immutable metadata anchor). The selected runtime resolver's metadata
has its own independent anchor and exact closure; do not mix one GC root with a
store-path list from a different anchor.
The matching standalone rooted fixture `/tmp/agent-safe-session-helper-canonical.json` was
sent to the session owner; its temporary root must remain until their tests end.

Host approval bridge refresh: package
`/nix/store/65il7gh29bq7b3x5z2qbia52as9ixpqf-agent-safe` and both Nix checks built
successfully after the real bridge tests landed. The policy check supplies
`APPROVALS_PYTHON` from pinned `hostPython` and uses `bun test --timeout 0`.
Result: **82 pass / 1 explicit doctor-fixture skip / 278 assertions**, including
all six real private Unix socket/registry/separate-CLI tests (peer identity,
capability/session/replay denial, preview binding/consumption/disconnect denial,
shared file/GitHub decisions, grants/revocation, permissions and fake-clock
expiry). Python `host-ui/socket.py` remains beside its TypeScript callers.
No real credentials or native client were used by these bridge fixtures.

Readability checks ran on the touched Python/TypeScript: resolver clean;
formatting feedback applied to tests, one advisory duplicate-block warning for
independent JSON metadata assertions retained rather than introducing a helper.
Codehygiene advertised 0.8.0; installed 0.5.0 was used without updating tools.
`git diff --check` passed. No commit, push, global install or host app config edit.

**Superseded helper warning:** approval integration exposed a clean-proxy child
re-exec in `request_access.ts` that dropped the initial wrapper's Bun flags.
The old `cyzmq...` package reproduced malicious project preload execution under
`AGENT_SAFE_ACCESS_URL` plus `HTTP_PROXY`, despite the outer wrapper being safe.
The approvals owner fixed the child to use literal `--no-env-file
--config=/dev/null`; the isolated guest's minimal `/dev/null` is trusted. The
installed-helper regression now forces that branch from a malicious project for
all three selected clients, not only plain `--help`. Old helper snapshots before
`79sp03...` are superseded for approval use. The separately recorded older doctor
fixture is enforcement evidence only, not approval-helper release acceptance.

The earlier step-1 receipt follows for provenance/history; its old host package,
Bun and manifest examples predate this integration update.

## Delivered scope

Three actual official release artifacts, reproducibly fetched and ELF-patched by
Nix, plus a host-only resolver for **full trusted profile attribute lists**.
No mutable installation, host application replacement, credential reads, model
requests, commits, or pushes were performed. This is package/closure delivery,
not authentication, adapter, namespace, networking, or full Linux acceptance.

### Artifact pins

| Client | Version | Official artifact source |
| --- | --- | --- |
| Pi | 1.10.0 | `https://github.com/earendil-works/pi/releases/download/v1.10.0/pi-linux-{x64,arm64}.tar.gz` |
| Claude Code | 2.1.232 | `https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/2.1.232/linux-{x64,arm64}/claude` |
| OpenCode | 2.2.5 | `https://github.com/anomalyco/opencode/releases/download/v2.2.5/opencode-linux-{x64,arm64}.tar.gz` |

SHA256 of downloaded bytes, enforced by `fetchurl` (not computed from a mutable
host installation):

| Client | x86_64-linux | aarch64-linux |
| --- | --- | --- |
| Pi | `9d3ab63c88f9974b74526b206592f50b2ef6e5858a5016d174a0234b28a6bd82` | `8a481b3a167f8442813e2263b1f6025a99480ac39b1d02f841b4627a8b2aaaba` |
| Claude | `61d23f8749136907d586d5b11831ea8a5234d4c1dea40a5e55c33b52e204c6d1` | `20797ebc644dfc47a69865c46d5cf702c7dbedd48d4268063b8828ebd55b39d0` |
| OpenCode | `09f44302c10fd036912f59c81fd1aef5df45dd06f649197f9dfc9bbe2a79614e` | `5a528f42caf576c6cdece6a191eb273d3db54effa5518e0402684d8f8026aeb6` |

Pi/OpenCode hashes were checked against GitHub release asset `digest` metadata;
Claude hashes against the official versioned `manifest.json`. Those primary
sources were queried without reading credentials. Fixed hashes protect subsequent
builds against changed artifacts; they are not independent publisher signatures.
These are official **binary** distributions, not claims of source reproducibility.
Nix patches ELF interpreter/RPATH and wraps executable entry points. Pi's native
X11 module requires `libxcb`; the initial build correctly failed without it, and
the final derivation includes it. Claude's wrapper disables automatic client
updates and installation checks; adapters must separately prevent plugins,
configuration discovery, package downloads and other executable integrations.

Both declared platforms are glibc Linux only; no Darwin, musl, or Windows output.
Actual builds and execution were validated on **x86_64-linux only**. aarch64
outputs evaluate to derivations, but were not built or executed here. Claude is
proprietary/unfree; the flake intentionally enables that package's evaluation.
No claim about native arm64 or pre-AVX CPU compatibility is made.

The existing official Pi source flake remains locked at
`earendil-works/pi@23b38e60d3506a7fefc2b31db65e680f4d7a8350` (v1.10.0).
The new binary package does not build that source tree. No lock update was needed:
profile packages and host tools use the existing official NixOS/nixpkgs input,
revision `b6018f87da91d19d0ab4cf979885689b469cdd41`, NAR hash
`sha256-twXPFqFsrrY5r28Zh7Homgcp2gUMBgQ6WDS98Q/3xFI=`. Nothing resolves through
a local checkout pin, project flake, ambient registry, or unlocked channel.

### Authentication compatibility boundary

Pi 1.10.0 is deliberately newer than the installed 1.5.2 research reference;
actual version-specific startup and refresh must be checked by adapters/auth.
Claude 2.1.232 retains the research reference version; this package does not add
`--bare` or otherwise replace native OAuth. OpenCode is **v2.2.5**, not the old
Nixpkgs 1.1.14 package: its native credential/session SQLite and service behavior
must be handled by the v2 adapter. Do not assume `auth.json`, import the host
conversation database, attach to the host worker, or copy rotating tokens as a
substitute for refresh compatibility. Packaging reads no auth files and cannot
certify native auth parity. Unsupported auth modes must still fail closed.

## Exports and exact integration interface

Linux flake package exports:

- `agent-safe-pi`, `agent-safe-claude`, `agent-safe-opencode`: individual clients.
- `agent-safe-resolver`: host-only `bin/agent-safe-resolve`.
- `agent-safe`: launcher plus `bin/agent-safe-resolve` and
  `share/agent-safe/host-tools.json`.
- checks `agent-safe-packages` (deterministic resolver/audit unit tests) and the
  existing `agent-safe-policy` check. Actual Nix integration is opt-in below.

The host backend first validates trusted TOML and selects its **entire** profile
`packages` list. It then invokes the immutable packaged resolver, not a shell:

```text
<agent-safe>/bin/agent-safe-resolve
  --client pi|claude|opencode
  --packages-json '["bashInteractive","coreutils","git","ripgrep"]'
  --session-root /absolute/canonical/private/session-directory
```

`session-root` must already exist, be nonsymlinked/canonical, user-owned, and mode
0700. It must not already contain `runtime-root`. The backend owns this trusted
host directory; do not grant it or the resolver to the sandbox. Attribute strings
are syntax-validated, must name derivations in the pinned package set, and are
passed as data using `builtins.fromJSON`, not interpolated Nix expressions. Lists
can be empty. There is no implicit baseline merge: callers wanting default tools
must supply those attributes. For split packages, request development outputs
explicitly, e.g. `openssl.dev`; this is a runtime closure resolver, not a project
dev-shell evaluator or environment-variable synthesizer.

Successful stdout is exactly one JSON object (diagnostics go to stderr):

```json
{
  "schema": 1,
  "client": "pi",
  "version": "1.10.0",
  "binary": "/nix/store/...-agent-safe-pi-1.10.0/bin/pi",
  "attributes": ["bashInteractive", "coreutils"],
  "clientRoot": "/nix/store/...-agent-safe-pi-1.10.0",
  "packageRoots": ["/nix/store/...-bash-interactive-...", "/nix/store/...-coreutils-..."],
  "clientOrigin": {"url": "official artifact URL", "sha256": "64 hex digits", "version": "1.10.0"},
  "storePaths": ["every exact recursive runtime reference, including the metadata file"],
  "pathRoots": ["selected client/bin", "each requested package/bin that exists"],
  "gcRoot": "/absolute/canonical/private/session-directory/runtime-root",
  "manifestPath": "/nix/store/...-agent-safe-runtime.json",
  "resolverOrigin": {"type": "github", "owner": "NixOS", "repo": "nixpkgs", "rev": "locked revision", "narHash": "locked NAR hash", "lastModified": 0},
  "system": "x86_64-linux"
}
```

This example abbreviates paths; **actual output contains complete paths and the
complete closure**, not patterns. `manifestPath` is immutable store metadata
containing the selected roots/version/artifact origin; the enriched stdout object
also carries the resolved closure, PATH, GC root and resolver origin. Persist that
stdout object in host session state if needed. It is not sufficient to read only
the store metadata file when reconstructing a sandbox.

Backend requirements:

1. Use `binary` as the exact client executable, `pathRoots.join(":")` as PATH.
   Profiles are full replacements; never append ambient host PATH.
2. Mount **only** `storePaths`, each RO at its exact store path. A store path may
   be a regular file (the metadata anchor), not only a directory. Do not expose
   `/nix/store`, another client's closure, or the launcher/resolver/host-tools
   closure wholesale. Runtime libraries and shell interpreters are included by
   Nix references even when they are not PATH entries.
3. Keep `gcRoot` for the complete session/restart lifetime. Nix creates and
   registers this indirect GC root before the resolver returns. It protects the
   selected package roots and all transitive references via immutable metadata.
   Do not delete/repoint it while descendants may execute. After terminating the
   entire session, remove the private session directory/root. Failed build/audit
   removes its root and returns nonzero without a usable manifest.
4. The resolver audits **all** recursive closure paths, not only PATH. It rejects
   `gh` packages and executable names anywhere (including hidden wrapper targets
   and bundled `lib/.../gh`), plus unselected Pi/Claude/OpenCode package/executable
   names. This is a trusted-package identity/content audit, not a malware scanner
   that can identify arbitrary renamed/recompiled code. Profile configuration is
   trusted; it must not name hostile packages. Auth/network/execution confinement
   remains independently mandatory.
5. Treat failure as a blocker. No fallback to installed host clients, old
   OpenCode, unrestricted store mounts, project flakes, or mutable installs.

`host-tools.json` contains absolute immutable host executable paths:
`python`, `bun`, `nix`, `nixStore`, `bwrap`, `systemdRun`, `systemctl`, `gh`, `git`,
`openssl`, and `versions = { gh = "2.93.0", git = "2.51.2" }`. The launcher includes
Python3 stdlib plus pinned `tomlkit` for host-only trusted-config persistence.
The host OpenSSL 3.6.2 tool is available for the auth relay's per-session TLS
material. Python imports (`tomlkit`, `ctypes`, `pty`, `fcntl`, `threading`),
OpenSSL/Git/gh version execution were separately verified. `gh`/Git here are for the host-only scoped
broker using existing host authentication, **not guest access**. Host tools are
not added to `runtime.nix`'s selected closure. Python enters the guest only if an
explicit profile/helper runtime selection needs it.

## Verification receipts

Executed Nix builds (no mutable installs):

```sh
export PATH=/nix/var/nix/profiles/default/bin:$PATH
nix build .#agent-safe-pi .#agent-safe-claude .#agent-safe-opencode \
  .#agent-safe-resolver .#checks.x86_64-linux.agent-safe-packages \
  .#checks.x86_64-linux.agent-safe-policy --no-link
nix eval --raw .#packages.aarch64-linux.agent-safe-pi.drvPath
nix eval --raw .#packages.aarch64-linux.agent-safe-claude.drvPath
nix eval --raw .#packages.aarch64-linux.agent-safe-opencode.drvPath
```

Result: **all succeeded**. Commands ran from filtered source snapshot
`/tmp/agent-safe-source-ubsm_2ov` containing regular/symlink tracked files and
untracked foundation/new files. Evaluating `path:.` in the live checkout would
otherwise try to copy the unrelated `herdr-app.sock`. This temporary source is
not a flake input pin. The same derivations were also built directly from the
owned Nix expression in the current checkout.

Actual x86_64 client outputs:

```text
/nix/store/xrqixxn9waq74wy134fr171m3nj461lg-agent-safe-pi-1.10.0/bin/pi
/nix/store/f7pmzkwhydfd5x1rbwzn94p1f9x92f39-agent-safe-claude-2.1.232/bin/claude
/nix/store/av87395qvhvbbwiqcx8clvs8a1x74zzs-agent-safe-opencode-2.2.5/bin/opencode
```

Actual host launcher/resolver with host broker tools:
`/nix/store/aab2axjqabj74hyavp8f6gs0kxy7cnj2-agent-safe`.

```sh
AGENT_SAFE_TEST_RESOLVER=/nix/store/aab2axjqabj74hyavp8f6gs0kxy7cnj2-agent-safe/bin/agent-safe-resolve \
  /home/firesquid/.nix-profile/bin/bun test --timeout 0 test/agent-safe-packages.test.ts
```

Result: **5 pass, 0 fail, 65 assertions**. The integration builds and executes all
three real clients (`--version` only); switches each full profile from
`[bashInteractive, coreutils]` to `[jq]`; verifies registered GC roots, exact
`nix-store --query --requisites` closure, and rejection when an actual client's
closure is audited as an unselected client. Actual `gh` profile build is rejected
by closure audit and its root is removed. Unit tests also cover bundled executable
`gh` outside PATH, wrapper/versioned names, invalid attributes, and unsafe/reused
session roots. No timing assertions or sleeps; the documented CLI disables the integration
timeout. Bun 1.3.3 ignores zero in both per-test `timeout: 0` and
`setDefaultTimeout(0)`, so **the explicit CLI `--timeout 0` is required** for real
Nix tests. Both ineffective API forms were tested and removed rather than left
as a false fix; ordinary `bun test` with integration enabled can otherwise hit
Bun's default 5000 ms limit. Without `AGENT_SAFE_TEST_RESOLVER`, four unit tests run and the real Nix test is
explicitly skipped (as in the Nix unit check).

The existing policy check also built successfully. `ruff check` passed for the
resolver. Codehygiene ran using pinned Nix Python+NumPy after the host Python
reported missing NumPy; formatting feedback was applied. The resolver passed
with no squiggles; the single remaining dense test-interpolation line was wrapped.
Available codehygiene
update: 0.8.0 (installed 0.5.0). No host package update was performed.

### Remaining limitations / next owner

- Authentication refresh and real native tool/model exchanges are **not tested by
  this package task**; auth/adapters own that evidence, using these exact pins.
- aarch64 runtime acceptance and nonstandard/old CPU support remain unverified.
- Namespace/cgroup/socket/network/approval/GitHub broker enforcement is separate.
- Session lifecycle code must preserve/remove GC roots at the boundaries above;
  this resolver does not launch or supervise client descendants.
- Manager must stage the untracked foundation/new files before ordinary Git-flake
  evaluation and independently verify before marking step 1 complete.
