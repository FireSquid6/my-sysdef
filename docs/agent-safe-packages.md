# agent-safe packages and runtime resolver (Linux step 1)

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
