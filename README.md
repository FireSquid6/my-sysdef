# Personal machine configuration

This checkout uses a **Nix flake for userspace on existing Linux and macOS hosts**.
It does not install an operating system or manage OS deployment.

- **Shared workstation:** kotoko and deisslaptop use the same desktop runtime,
  applications, development tools and editable configuration, with minor explicit
  host differences. `.#kotoko-apps` and `.#deisslaptop-apps` are thin instantiations
  of the **same inventory**, retaining their names for profile compatibility.
  See [the shared desktop guide](docs/nix-desktop.md).
- **Standalone Home Manager:** the shared workstation home uses current desktop
  Home Manager/Nixpkgs and the same package bundle. Headless/core homes retain
  stable Home Manager. Neither mode changes the kernel, bootloader or services.
- **Mac mini:** `firesquid@mac-mini` uses standalone Home Manager on Apple
  Silicon. See the [macOS adoption and update guide](docs/nix-macos.md).

**kotoko's shared package profile is installed.** Fresh shells resolve Bun, Pi,
Claude, OpenCode, AGS, Hyprland and editors through `~/.nix-profile/bin`. User
application links, fonts and native-portal graphics boundaries are adopted with
private backups. The live compositor/AGS and services were not restarted.
The Nix GTK widget smoke, Vulkan-rendered test window and Hyprland Lua config
check passed; a real compositor login/lock/suspend cycle remains untested.
SDDM session registration still needs sudo. deisslaptop has not been deployed;
its GPU setting remains explicitly unset until the actual hardware is confirmed.

Start with [the migration guide](docs/nix-migration.md),
[decisions and assumptions](docs/nix-migration-assumptions.md), and
[the historical package mapping](docs/nix-package-mapping.md). Building is not
installation, profile upgrade, Home Manager activation or a graphical test.

## Layout

- `flake.nix`, `flake.lock`: pinned inputs and entry points.
- `nix/hosts.nix`: explicit account, checkout, profile and host GPU selection.
- `nix/packages/workstation-packages.nix`: shared workstation inventory.
- `nix/packages/workstation.nix`: shared bundle/profile builder.
- `nix/graphics/default.nix`: generic graphics wrapper driven by host selection.
- `nix/home/workstation.nix`: shared workstation Home Manager module.
- `nix/profiles/`, `nix/modules/`: core/workstation choices and shared user modules.
- `nix/packages/`: reproducible/adapted application packages.
- `nix/tests/`: package and session contracts, not runtime acceptance tests.
- Existing `dotfiles`, `neovim`, `pi`, `claude`, `hermes`, `herdr`, `opencode`, and
  `ags` directories remain editable sources. Private agent state is not owned.
- `scripts/prepare-home.py`: read-only adoption plan by default; explicit private
  backups and guarded legacy-directory detachment only with `--apply`.

The retired TypeScript configuration engine and engine-only tests have been
removed. Live dotfiles, backups and runtime state remain.

## Agent-safe (in development)

From this trusted checkout, `nix run .#agent-safe -- pi --explain` inspects
project/profile/model policy without credentials or sessions. From another
workspace, use the built CLI's absolute path—never that workspace's flake. The Linux CLI accepts only narrow trusted
options and gates launch on packaged enforcement/native-auth prerequisites.
Real Root native-client, bounded OpenCode SDK and GitHub assembly proofs are
collected separately from CLI unit tests. This is not a full release. See [commands, setup and limitations](docs/agent-safe.md) and the
[deferred native macOS handoff](docs/agent-safe-macos-handoff.md).

## Minibox desktop

`minibox-one` keeps the core tools and adds a small DWM/X11 session, Alacritty
(with the shared Tokyo Night colors), and JetBrains Mono Nerd Font. It does not
install the workstation desktop bundle or enable a display manager/autologin.
The X server, input driver and AMD Mesa wrapper are supplied by Nix; the host
still supplies the kernel, amdgpu and logind/console permissions.

Apply with `./nix-update.sh --no-refresh`, then log in on a **local Linux TTY**
and run `start-minibox-desktop`. It deliberately refuses SSH/terminal-window
launches. Display `:0` must be free. Existing SSH/agent sessions are not stopped.

| Shortcut                           | Action                                              |
| ---------------------------------- | --------------------------------------------------- |
| Super+T or Super+Shift+T           | Open Alacritty                                      |
| Super+Shift+Q                      | Close focused window                                |
| Super+H/K, Super+J/L               | Previous/next window (DWM stack, not spatial focus) |
| Super+1–9                          | Switch workspace/tag                                |
| Super+Shift+1–9                    | Move window and follow                              |
| Super+Ctrl+1–9                     | Move window without following                       |
| Super+Enter                        | Promote window to master                            |
| Super+Space                        | Switch tiled/floating layout                        |
| Super+Shift+Space or Super+Shift+F | Toggle floating window                              |
| Super+Ctrl+H/L                     | Resize master area                                  |
| Alt+Shift+left/right drag          | Move/resize floating window                         |
| Super+Ctrl+Shift+Q                 | End desktop session                                 |

DWM's compiled bindings live in `nix/packages/dwm/config.h`; rebuild after edits.
`nix build .#checks.x86_64-linux.minibox-desktop` checks workspace bindings,
window closing, terminal launching and the non-TTY guard under Xvfb.

## Nanosync

Nanosync is pinned from `github:firesquid6/nanosync` in `flake.lock` and installed
on minibox-one and both workstations. Upstream currently packages x86-64 Linux
only; the portable ARM example does not include it. Hyprland starts a detached
`sync` tmux session syncing `~/notes` in continuous watch mode instead of opening Obsidian.
Existing vault bindings, credentials and runtime data remain unmanaged.

The upstream repository is private. On each host, grant Nix GitHub access before
updating or fetching it (requires an authenticated `gh` with repository access):

```sh
NIX_CONFIG="${NIX_CONFIG:-}
access-tokens = github.com=$(gh auth token)" ./nix-update.sh --no-refresh
```

If migrating a manual install, back up `~/.local/bin/nanosync` after activation
so it cannot shadow the Nix executable. Upstream's current command/state format
is a breaking redesign; review its operations documentation before using old data.

## Herdr machine onboarding

Run `./onboard.sh` from an up-to-date sysdef checkout on the machine you want
to enroll. It uses the machine's Tailscale name, not its OS hostname. Each
host needs Herdr Core, a tailnet SSH server with an Ed25519 host key, and a
user who can log in over SSH. The invoking machine also needs `tailscale`,
`jq`, and OpenSSH tools. If prompted, log in to `desktop.trex-city.ts.net`
and verify its SSH host key before accepting it.

`desktop` bootstraps the other hosts through its saved Herdr connections.
The script exchanges public keys to grant shell access between roster members,
pins their SSH host keys, and registers direct routes in the default Herdr
session. It keeps existing working routes and does not copy private keys.
Commit and push any change to `onboard-hosts.txt` so the next machine gets the
updated roster. If a machine was offline, rerun when it's back; the reachable
machines are set up first. A changed host key or conflicting saved route needs
manual review before retrying.

## Host updates (explicit mutation)

```sh
# On a reviewed, known host only:
./nix-update.sh
# Optional build parallelism:
./nix-update.sh --max-jobs 2 --cores 20
# Apple Silicon Mac (explicit, pinned inputs; adopt existing files first):
./nix-update.sh --host mac-mini
```

The updater builds before applying changes. On Linux it also updates the lock
file by default; `mac-mini` always uses pinned inputs. On
`desktop` (formerly `kotoko`) and `deisslaptop`, it upgrades the existing workstation user-profile
entry. On `minibox-one`, it switches the full `firesquid@minibox-one` Home Manager
configuration, including managed Pi skills. Use `--no-refresh` to keep pinned
inputs. Review and commit lock/recipe changes; review the migration guide before
first adopting a home's files.

No OS activation, sudo, explicit compositor/service restarts or garbage collection
occurs. Home Manager may reconcile managed services on minibox. Running applications
retain their old code. Never kill Herdr holders or log out active agents to complete migration.
The base system, drivers, PAM/Hyprlock, portals, Steam/FHS integration and
privileged services remain native. Keep native fallbacks and private backups.
The separate `start-nix-hyprland` launcher and **Hyprland (Nix)** login session
require reviewed graphics setup and a future planned login; package installation
does not switch the live compositor.

## Automatic Nix garbage collection

On a Linux host with the multi-user Nix install, enable the separate user timer
once from this checkout:

```sh
install -Dm644 nix/systemd/nix-gc.service ~/.config/systemd/user/nix-gc.service
install -Dm644 nix/systemd/nix-gc.timer ~/.config/systemd/user/nix-gc.timer
systemctl --user daemon-reload
systemctl --user enable --now nix-gc.timer
systemctl --user list-timers nix-gc.timer
```

The timer runs on Mondays at midnight local time and catches up after missed runs.
It removes non-current generations of your default Nix profile older than 30 days,
then collects unreachable store paths. Those generations can no longer be rolled
back to. Lingering lets the timer run while you're logged out.

## Standalone home adoption

Enable `nix-command` and `flakes` in your existing Nix configuration, then review
`nix/hosts.nix` before evaluating or building a specific home:

```sh
nix flake check --no-build --all-systems
nix build '.#homeConfigurations."firesquid@minibox-one".activationPackage' --no-link
python3 scripts/prepare-home.py --configuration firesquid@minibox-one
```

These commands do not activate a home or move conflicts by default. Follow the
migration guide for reviewed backup, first switch and rollback; never use sudo
for user-profile/Home Manager commands. Existing workstation editable links stay
in place: the current desktop rollout does not require whole-home activation.

## Validation boundary

Evaluation checks derivations; builds download/compile outputs without testing
login, GPU acceleration, PAM, portals, Steam, suspend or monitor behavior. A full
`nix flake check` can build large package and Home Manager closures. ARM evaluation
is not an ARM runtime test. Current validation includes full flake evaluation,
Nix linting, built shared/profile/graphics/bundle contracts, 457 Bun tests and
9 home-adoption tests. The full Bun run used the installed Bun 1.4.4; its live
Neovim test requires the temporary `/tmp/opencode` parent directory.
