# Offline default-native GitHub credential assembly

## Verified artifact

`/nix/store/fk1sgn7g05gpcy7srblg73286vzajg9v-agent-safe-github-native-fixture`

```sh
/nix/store/fk1sgn7g05gpcy7srblg73286vzajg9v-agent-safe-github-native-fixture/bin/test-native
```

Result: **1 pass, 0 failures, 26 assertions**. The test uses the immutable
production `host-worker.ts` composition and unchanged `ghCredential`, not the
older resource fixture's hardcoded account/credential callback. It executes the
original pinned **gh 2.93.0**, including `auth status --active --hostname
github.com --json hosts`, `auth git-credential get`, real HTTPS `/user`, repository
metadata discovery and native `gh repo view` through the bounded worker.

The fake owned account home is exclusively created at
`/run/user/UID/agent-safe-native-fixture/home`; its canonical `.config/gh/hosts.yml`
contains only `fixture-not-a-real-token`. An existing fixture directory causes a
failure, not reuse or deletion. Neither source `GH_TOKEN` nor `GITHUB_TOKEN` is
present. The wrapper checks their **presence**, never reads their values.

## What this proves

- Native file-token source selection runs through actual gh, without a fake gh,
  stdout shim, credential callback, or direct invocation bypassing the worker.
- The account is discovered from native configuration and frozen. A requested
  launch-account mismatch, subsequent native active-account switch, and HTTPS
  identity mismatch all deny before repository work. A separate phase-sensitive
  negative verifies a fresh real `status` → `helper` command sequence, then
  returns Bob only for the post-helper `/user`. Its exact counter increases by
  one, with zero subsequent work. Native gh 2.93's JSON status reads the native
  selected account without an HTTPS `/user` probe; the subsequent real helper
  invocation proves unchanged `ghCredential` accepted Alice/success from status.
- Actual gh status/helper invocations leave nonsecret command markers. The mock
  observes real HTTPS `/user`; successful work contains no credential text.
- Every job has an independent transient service with CPU **100%**, memory
  **1 GiB**, swap **0**, tasks **256**. Production bootstrap/worker checks and the
  test-only preload read back cgroup limits **before credential acquisition**.
  The test also asserts the returned readback.
- An explicit server request handshake holds native authentication; abort then
  rejects the operation and awaits the production service cleanup/reap. No test
  sleeps or wall-clock completion assertions are used.

The production bootstrap's controller-EOF lease handling, service
`KillMode=control-group`, stop/readback and descendant cleanup are unchanged.
This new test exercises cancellation during native authentication; it does not
claim a new independent controller-death/EOF or detached-descendant campaign.
Those remain the existing bounded-worker component proofs. The existing
file-size-resource subprocess regression was rerun separately: 1 pass, 0 fail
(142 other tests filtered out).

## Deliberate test-only transport substitutions

Only this private Nix output prepends `fixtures/native-preload.ts` to its copied
production worker. It wraps **real fetch**, with fixed `api.github.com` origin,
fixed route allowlist, 64-request ceiling, redirects disabled,
loopback-only proxy, fixture CA and **`rejectUnauthorized: true`**. Unknown origins/routes
fail; there is no live fallback. Original production source/default behavior is
not changed.

The immutable executable wrapper invokes isolated Python (`-I -S`), validates the
private control file, then `execve`s original gh. For auth commands only,
it sets the same private loopback proxy and fixture CA, and redirects D-Bus to the
**nonexistent private fixture socket**
`/run/user/UID/agent-safe-native-fixture/no-keyring-bus`. This is intentionally
**not a Secret Service/keyring storage test**. Root and `ghCredential` still pass
and validate the canonical owned `/run/user/UID/bus` pointer, but real gh cannot
contact that host service. No host credential/configuration contents are read.
Real GNOME-keyring storage is the separate frozen component documented in
`docs/agent-safe-keyring.md`; this fixture does not repeat or replace it.

The TLS listener binds an **ephemeral** port on `127.0.0.1`; there is no fixed TCP
port or generic forwarding proxy. After explicit server readiness, setup writes
one `control.json` with mode 0600 under the exclusive owned 0700 fixture root.
Both the gh wrapper and fetch preload require the exact owned regular file
(opened with `O_NOFOLLOW`), bounded size, exactly `port`/`ca` fields, an integer
port in 1–65535, and the **immutable fixed CA path**. No caller-controlled origin,
CA or environment flag is accepted; missing/unsafe control fails closed. The test
makes this control world-readable and proves both validators refuse it before
any HTTPS request. Existing `startGithubTls` request/body/response/socket limits
and CONNECT authority/route restrictions are unchanged. Runs are deliberately
**one fixture at a time** because the private root is a singleton; a directory
collision fails rather than reusing any other run's state. Certificates/private keys are fake test
material generated inside the Nix build and included only in this private
fixture output. They must never be used for production trust.

## Private Root integration API

From the artifact above:

```ts
import { startNativeCredentialFixture } from "ARTIFACT/lib/agent-safe/github/fixtures/native-fixture.ts";
import { nativeCredentialFixtureBoundedGithubService } from "ARTIFACT/lib/agent-safe/github/service.ts";

const fixture = await startNativeCredentialFixture();
// fixture.home; fixture.tools; fixture.tls = { key, cert, ca: absoluteFile }
// Root's trusted test constructor seam calls nativeCredentialFixtureBoundedGithubService.
// Finally await rootService.close(), then await fixture.close().
```

The constructor has exactly the `createBoundedGithubService` ABI. It requires its
immutable private marker, fixed fake config path and packaged gh wrapper; permits
only absent or canonical keyring pointer; and fixes the fixture cgroup budget.
Production packages have no marker, preload import or wrapper. There is no new
public CLI argument, environment switch, URL/path override, guest manifest or
production dependency.

The controller also exports `setAccount("alice" | "bob")`,
`setLogin("alice" | "bob")`, `setCredentialLogin("alice" | "bob" | undefined)`,
`counts()` (including status/post-helper identity phase counters), `commandLog()`
and `holdIdentity()` (an
explicit request-readiness promise). These mutate only fake native configuration
or mock server identity, never return credentials. Calls are serial because home
is deliberately fixed; the port is ephemeral.

**Boundary:** this artifact proves native credential **assembly**, not keyring
storage or the complete Root composition. Root CLI/model/session assembly and its
final gate belong to the independent Root integration proof. A green result here
must not by itself enable that gate or claim all three native clients were
retested.

## Rebuild from the checkout

```sh
/nix/var/nix/profiles/default/bin/nix build --impure --no-link --print-out-paths --expr '
  let
    lock = builtins.fromJSON (builtins.readFile /home/firesquid/sysdef/flake.lock);
    pkgs = import (builtins.fetchTree lock.nodes.nixpkgs_3.locked) {
      system = "x86_64-linux";
    };
    desktop = import (builtins.fetchTree lock.nodes.nixpkgs-desktop.locked) {
      system = "x86_64-linux";
    };
  in import /home/firesquid/sysdef/nix/packages/agent-safe/github-native-fixture.nix {
    inherit pkgs;
    bun = desktop.bun;
    basePackage = /nix/store/a5cx137bjkqzayh66a71bi0x7qy0bk9l-agent-safe;
  }
'
```

Dependency sources are the existing locked upstream GitHub Nixpkgs inputs; no
local checkout is a shared dependency pin. The explicit basePackage is the
already collected immutable host artifact, supplying its paired Bun 1.4.4,
Python `6434…`, systemd 258.7 and existing runtime libraries. No global install,
namespace/security relaxation, real API or host keyring service is needed.

Normal mutable-checkout `bun test` discovery explicitly skips this packaged-only
test. It runs only when the Nix output has the exact expected native-settings
marker plus base-tools manifest. An output containing `bin/test-native` but an
invalid/missing marker throws instead of silently skipping, and the immutable
launcher is independently verified to run **one** test.

Targeted strict TypeScript checking passes. Codehygiene passes the TypeScript
fixture modules; retained findings concern the agreed test constructor name,
explicit token-presence assertion (not error swallowing), and defensive Python
control-file validation layout.
The installed checker reports an available update, 0.5.0 → 0.8.0; nothing was
updated.
