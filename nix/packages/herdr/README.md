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

`browser.nix` packages `herdr-browser`, `herdr-page` and `herdr-open-url` from
`firesquid6/herdr-forks` for every x86-64 Linux host and the Mac, where it also
brings Google Chrome from nixpkgs. Chrome runs on the computer
you sit at; its network and its agents are on the workspace's machine. In Herdr,
**Ctrl+Space** then **b** opens a browser pane in a new tab, **r** splits the
current pane to the right with a browser, and **w** opens a Chrome window. A machine's browser is in panes or in a window, not both.
`herdr/mods/browser-pane` is a copy of `browser/mods/browser-pane` from the pinned
revision; replace it when updating the pin (a flake check compares them). See the
[browser README](https://github.com/FireSquid6/herdr-forks/blob/main/browser/README.md).

`screen.nix` packages `herdr-screen` from the same pin for the same machines. In
Herdr, **Ctrl+Space** then **d** shows an `adm` desktop, Android emulator or iOS
simulator from the workspace's machine. It uses its own Bun, because it needs
`Bun.Image`. On the Mac it also brings the prebuilt `idb_companion`
(`idb-companion.nix`), unmodified to keep its code signature. `herdr/mods/screen-pane`
is a copy of `screen/mods/screen-pane`, compared by the same flake check. See the
[screen README](https://github.com/FireSquid6/herdr-forks/blob/main/screen/README.md).

minibox-one runs Herdr Core without the app. `nix-update.sh` updates its core in
`~/.local/state/nix/profiles/herdr-core`, which `~/.local/bin/herdr-core` and
`herdr-core.service` use. The Mac keeps the native Herdr app, which updates itself.

After an update, reopen the app and run `hc server restart` on each machine to
use the new core. Running programs stay alive. On minibox-one the restarted core
runs outside `herdr-core.service`, which then stays inactive until the next boot.
That is why the unit uses `Restart=on-failure`: `serve` exits successfully when
another core is running, and `Restart=always` would retry forever.

## Shared workstation deployment

`.#desktop-apps` and `.#deisslaptop-apps` instantiate the same shared inventory,
combining these forks with Hermes and explicit host graphics selection. kotoko
uses the matching NVIDIA bridge; deisslaptop's GPU is unset pending hardware
confirmation. See [the shared desktop guide](../../../docs/nix-desktop.md).
The expanded profile is still building, not activated; the installed kotoko
bundle remains the older Hermes/Herdr profile. No new desktop/GPU tests or
remote deployment are claimed.

nixpkgs builds both packages with `doCheck = false`, so these recipes carry no
test-only patches. The desktop recipe still redirects nixpkgs' settings-page
substitution to the fork's `pages/updates.js`; `replaceRequired` fails the
evaluation if nixpkgs stops containing that path, instead of silently skipping it.

## Embedded browser

The Linux workstation launcher defaults browser panes to `herdr-cef`, built
from the desktop pin with the browser pin's CEF SDK and runtime. The client
needs a working Chromium sandbox. To use Chrome instead, quit Herdr and run
`HERDR_BROWSER_ENGINE=chrome herdr-app`. Standalone windows always use Chrome.

## Updating

```sh
nix flake update herdr-core herdr-app herdr-browser
```

The inputs name exact revisions, so change `rev` in `flake.nix` first. Update versions in `default.nix` to match each source's Cargo package version.
If Cargo dependencies change, run `./regenerate-hashes.sh` from the checkout root.
It refreshes and verifies all repo-owned package source, Cargo and npm hashes
against the current pins. Use `./regenerate-hashes.sh -p herdr-desktop` or
`-p herdr-core` to refresh only one package. Then build both applications:

```sh
nix build --no-link --impure --expr \
  '(builtins.getFlake (toString ./.)).packages.x86_64-linux.herdr-core.cargoDeps'
nix build --no-link --impure --expr \
  '(builtins.getFlake (toString ./.)).packages.x86_64-linux.herdr-desktop.cargoDeps'
nix build --no-link .#herdr-core .#herdr-desktop .#herdr-browser .#herdr-screen .#herdr-cef
nix build --no-link .#checks.x86_64-linux.desktop-contract
```

The inherited Zig dependency hash and nixpkgs source patches must also be
reviewed when the forks change Ghostty or affected source files. Do not bypass
hash failures or failing patches. Nix updates are explicit; these recipes do
not invoke a mutable application installer or activate the system.
