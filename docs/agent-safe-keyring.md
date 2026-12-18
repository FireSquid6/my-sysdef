# Offline Linux native GitHub keyring component fixture

**Verified: real gh 2.93.0 reads an obvious fake token from a real private
GNOME SecretService. This is not full broker/client acceptance.** No production
availability gate is changed.

## Artifacts and reproduction

Final verified package:
`/nix/store/nbd83131m40qcznky1fficsrb8xgddn9-agent-safe-keyring-fixture`.
Its `share/tools.json` records the exact immutable executables. It includes
GNOME Keyring 48.0, libsecret 0.21.7, D-Bus 1.14.10, GLib 2.86.3,
Python 3.13.12, systemd 258.7, Bun 1.4.4, and the real
`/nix/store/m5l4qsrv58z6q46ysg20gwv4jbb3hvkr-gh-2.93.0/bin/gh`.

Only these new source files implement this fixture:

- `scripts/agent-safe/github/keyring-fixture.ts`: transient-unit controller,
  verified bounds, validated native bubblewrap launch, cleanup check.
- `scripts/agent-safe/github/keyring-fixture.py`: private maintained daemons,
  readiness IPC, libsecret seeding and native gh assertions.
- `nix/packages/agent-safe/keyring-fixture.nix`: project-local fixture package;
  callable as `{ pkgs, bun, gh ? pkgs.gh }`. It copies the existing bounds
  verifier read-only. No root Nix/flake import is necessary to reproduce.
- `test/agent-safe-keyring.test.ts`: real offline integration proof. Without
  `AGENT_SAFE_KEYRING_FIXTURE_ROOT` it is explicitly skipped, not a mock pass.

Build from the current checkout, including its new untracked fixture files:

```sh
cd /home/firesquid/sysdef
NIX=/nix/var/nix/profiles/default/bin/nix
ROOT="$($NIX build --impure --no-link --print-out-paths --expr '
  let
    lock = builtins.fromJSON (builtins.readFile /home/firesquid/sysdef/flake.lock);
    pkgs = import (builtins.fetchTree lock.nodes.nixpkgs_3.locked) {
      system = "x86_64-linux";
    };
    desktop = import (builtins.fetchTree lock.nodes.nixpkgs-desktop.locked) {
      system = "x86_64-linux";
    };
  in import /home/firesquid/sysdef/nix/packages/agent-safe/keyring-fixture.nix {
    inherit pkgs;
    bun = desktop.bun;
  }
')"
"$ROOT/bin/agent-safe-keyring-fixture"
AGENT_SAFE_KEYRING_FIXTURE_ROOT="$ROOT" \
  /nix/store/0gk371kgjyv7s0az07hxjrl8g9k0pf3m-bun-1.4.4/bin/bun \
  test test/agent-safe-keyring.test.ts --timeout 0
```

Both dependency inputs above are fetched from locked upstream `NixOS/nixpkgs`
GitHub sources, not local checkout pins. At verification: stable revision
`b6018f87da91d19d0ab4cf979885689b469cdd41`, desktop/Bun revision
`c555305170f8bdcc9d420912c04cdf3d6d61d08c`. Nix may download build tools and
public sources from its configured caches; the **runtime fixture** cannot reach
the host network. Nothing is globally installed.

Additional checks actually passed:

```sh
/nix/store/0gk371kgjyv7s0az07hxjrl8g9k0pf3m-bun-1.4.4/bin/bun \
  node_modules/typescript/bin/tsc --noEmit --strict --target es2022 \
  --module esnext --moduleResolution bundler --types bun --skipLibCheck \
  scripts/agent-safe/github/keyring-fixture.ts test/agent-safe-keyring.test.ts
/nix/store/2mvmap7lwqrjx3ay5m57bfj5willn46q-python3-3.13.12-env/bin/python3 \
  /home/firesquid/.pi/agent/skills/codehygiene \
  scripts/agent-safe/github/keyring-fixture.ts \
  scripts/agent-safe/github/keyring-fixture.py test/agent-safe-keyring.test.ts \
  --check --no-color
```

## What actually ran

The final direct run and integration test both passed; the test reported
**1 pass, 0 failures, 16 assertions**. The kernel readback was:

```json
{"cpu":"100000 100000","memory":"1073741824","swap":"0","tasks":"128"}
```

The controller starts an independently bounded **user transient service** before
fixture work, with 100% CPU, 1 GiB memory, zero swap, 128 tasks, control-group
killing, and a 120-second hard lifetime (a failure/cleanup bound, not a timing
assertion). The worker verifies actual cgroup-v2 files using `bounds.ts` before
launching daemons. The controller waits for service completion, synchronously
stops its owned unit, and rejects a surviving populated cgroup; the test also
checks that the cgroup is gone or empty.

Only `/usr/bin/bwrap`, root-owned regular mode 0755, with SHA-256
`523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6`
is accepted. This is the validated native bubblewrap 0.11.1 required by this
AppArmor host. There is **no Nix bubblewrap fallback, permission change, or
sysctl relaxation**.

Bubblewrap unshares all namespaces, including network and PID, mounts only the
immutable Nix store plus fresh proc/dev/tmpfs, clears the environment, and gives
all children synthetic HOME/XDG paths. `/run` is fresh namespace-local tmpfs:
`/run/user/1000/bus` is created **inside that namespace**, never mounted from,
bound over, connected to, or modified on the host. This gives gh the canonical
production-shaped bus path without exposing the real desktop bus. Synthetic
passwd/group entries satisfy D-Bus EXTERNAL authentication without reading host
account files. The host user manager is contacted only to manage the owned
transient unit, not to access SecretService.

A private `dbus-daemon --nofork` reports its socket address over stdout.
`gnome-keyring-daemon --foreground --components=secrets --unlock` receives a
fake unlock password through stdin. `gdbus wait` synchronizes SecretService
name acquisition while racing actual daemon exit. There are no sleeps or
wall-clock completion assertions. All owned subprocesses are killed/awaited in
`finally`; namespace tmpfs and sockets vanish at exit. Systemd independently
bounds lifetime and kills remaining descendants if the controller is lost.

The synthetic gh config selects `agent-safe-keyring-fixture`, includes
`config.yml` version `"1"`, and contains **no `oauth_token` or token value**.
The version matters: gh's real legacy multi-account migration otherwise removes
a token-free host entry while searching for the old unkeyed credential. It is
not a credential-store workaround.

The fixture proves credential absence before seeding; `secret-tool store`
seeds an obvious fake token with attributes `service=gh:github.com` and
`username=agent-safe-keyring-fixture`; `secret-tool lookup` independently
checks it. Real gh's `auth git-credential get` must then return exactly four
fields: `protocol=https`, `host=github.com`, the selected fixture username, and
the exact fake password. Native gh also confirms the selected config user.
Both gh config files remain unchanged. Clearing the real SecretService item
must make native gh credential lookup fail again. The fake secret is only in
memory/IPC and GNOME's private temporary keyring, never plaintext gh auth files,
argv, returned proof, or logs.

## Limits and observed failures

- This proves only **native credential-storage lookup**, not
  `credentials.ts:ghCredential()` as a whole. That production adapter additionally
  calls networked `gh auth status` and fixed `/user` account verification. Neither
  is called here. No live credential, GitHub API, authenticated write, client,
  model request, real HOME, or real desktop keyring is used.
- This is an unlocked synthetic GNOME SecretService, not a locked interactive
  desktop keyring, PAM integration, cancellation stress test, or every Linux
  keyring provider. No new production auth-mode availability is declared.
- GNOME Keyring warned that insecure memory might be used without process
  capabilities. This fake-token fixture makes **no secure-memory claim**; no host
  permissions/capabilities were relaxed.
- Initial fixture-only failures were diagnosed, not stubbed around: an invalid
  empty Bun TOML configuration; D-Bus lacking a synthetic passwd entry; gh's
  legacy migration removing the synthetic token-free host; and the controller
  initially expecting compact rather than spaced JSON. All are corrected in
  the final artifact; native gh itself is unmodified.
- The Nix expression accepts trusted package arguments only; its metadata/script
  entrypoints are fixture machinery, not a guest-selectable production interface.
  Keep this package separate from production/guest closures.
- Codehygiene 0.5.0 passed all three touched code files without squiggles; it
  reported 0.8.0 available. No tool update or global install was performed.
