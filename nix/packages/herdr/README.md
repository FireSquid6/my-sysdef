# Herdr forks

The root flake pins `firesquid6/herdr-core` and `firesquid6/herdr-app` as
non-flake Git inputs, including their submodules. `default.nix` reuses the
nixpkgs `herdr-core` and `herdr-desktop` recipes with these sources and separately
hashed Cargo dependencies. `herdr-desktop` produces the `herdr-app` executable;
it is not a different application. Its core dependency is overridden too, so
its packaged fallback core is the same fork installed on PATH.

The workstation profile installs these packages instead of the unmodified
nixpkgs packages. They are also exposed as `.#herdr-core` and `.#herdr-desktop`.
Configuration files under `herdr/` still have the same Home Manager ownership.

The x86-64 Linux package enables the optional `browser` feature (native Wayland
and local spaces only). The locked `herdr-browser` input provides the fork's CEF
SDK and runtime recipe. Keep it compatible with the `cef` crate when changing
pins. The launcher supplies the runtime path; no browser sandbox bypass or setuid
helper is installed. The host must support Chromium sandboxing. In a local
space, run `herdr-app do browser.new` to open a browser tab.

## Shared workstation deployment

`.#desktop-apps` and `.#deisslaptop-apps` instantiate the same shared inventory,
combining these forks with Hermes and explicit host graphics selection. kotoko
uses the matching NVIDIA bridge; deisslaptop's GPU is unset pending hardware
confirmation. See [the shared desktop guide](../../../docs/nix-desktop.md).
The expanded profile is still building, not activated; the installed kotoko
bundle remains the older Hermes/Herdr profile. No new desktop/GPU tests or
remote deployment are claimed.

The fork's additional foreground-test scripts have their generated Bash shebangs
patched to the sandbox Bash. Its interactive SSH/bootstrap test joins nixpkgs'
two existing remote-bootstrap exclusions: those tests expect to copy the current
ELF remotely, a path nixpkgs deliberately disables for store-dependent binaries.
All remaining core/app checks stay enabled. A full build passed for the earlier
kotoko application-only deployment; that is not a completed expanded-profile build.

## Updating

```sh
nix flake update herdr-core herdr-app
```

Update versions in `default.nix` to match each source's Cargo package version.
If Cargo dependencies change, run `./regenerate-hashes.sh` from the checkout root.
It refreshes and verifies all repo-owned package source, Cargo and npm hashes
against the current pins. Use `./regenerate-hashes.sh -p herdr-desktop` or
`-p herdr-core` to refresh only one package. Then build both applications:

```sh
nix build --no-link --impure --expr \
  '(builtins.getFlake (toString ./.)).packages.x86_64-linux.herdr-core.cargoDeps'
nix build --no-link --impure --expr \
  '(builtins.getFlake (toString ./.)).packages.x86_64-linux.herdr-desktop.cargoDeps'
nix build --no-link .#herdr-core .#herdr-desktop
nix build --no-link .#checks.x86_64-linux.desktop-contract
```

The inherited Zig dependency hash and nixpkgs source patches must also be
reviewed when the forks change Ghostty or affected source files. Do not bypass
hash failures or failing patches. Nix updates are explicit; these recipes do
not invoke a mutable application installer or activate the system.
