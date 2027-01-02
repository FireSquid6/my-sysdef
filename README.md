# Personal machine configuration

This checkout uses a **Nix flake for userspace on existing Linux and macOS hosts**.
It does not install an operating system or manage OS deployment.

- **Shared workstation:** desktop and deisslaptop use the same desktop runtime,
  applications, development tools and editable configuration, with minor explicit
  host differences. `.#desktop-apps` and `.#deisslaptop-apps` are thin instantiations
  of the **same inventory**, retaining their names for profile compatibility.
  See [the shared desktop guide](docs/nix-desktop.md).
- **Standalone Home Manager:** the shared workstation home uses current desktop
  Home Manager/Nixpkgs and the same package bundle. Headless/core homes retain
  stable Home Manager. Neither mode changes the kernel, bootloader or services.
- **Mac mini:** `firesquid@mac-mini` uses standalone Home Manager on Apple
  Silicon. See the [macOS adoption and update guide](docs/nix-macos.md).

**desktop's shared package profile is installed.** Fresh shells resolve Bun, Pi,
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

## Agent sandbox

`sandbox` is installed on every x86-64 Linux host (desktop, deisslaptop, and
minibox-one) from the pinned [herdr-forks repo](https://github.com/FireSquid6/herdr-forks).
No local fork checkout is needed. Upstream does not support macOS or ARM Linux.

Shared profiles live in [`sandbox/`](sandbox/), one directory per profile.
On x86-64 Linux, Home Manager links `~/.config/sandbox` to that directory in the
editable checkout. The sandbox expects the checkout at `~/sysdef` (the minibox
Home Manager path `~/my-sysdef` resolves there). Before adopting the link, review
and back up any existing `~/.config/sandbox` directory; copy only reviewed profile
files into Git. On package-only workstations, after backing up the old directory,
create the same link with `ln -sT "$HOME/sysdef/sandbox" "$HOME/.config/sandbox"`.

After `./nix-update.sh --no-refresh`, run `sandbox build default` as your normal
user to load its image into rootless Podman. Rebuild a profile after changing
its tool flake or lock file. The host still needs rootless user namespaces and
subordinate UID/GID mappings. Then run `sandbox -- pi` from a Git checkout under
`~/source` or `~/worktrees`. Sandbox state, logins, and session history are
separate from the Git-tracked profiles and remain local.

On the workstation profile, `claude`, `pi`, and `opencode` use the packaged
sandbox and never fall back to the host. Use `raw-claude`, `raw-pi`, or
`raw-opencode` for an explicit host session. On package-only workstations (no
Home Manager activation), link these two status files if the destinations do
not already exist:

```sh
ln -sT "$PWD/claude/sandbox-status.sh" "$HOME/.claude/sandbox-status.sh"
ln -sT "$PWD/opencode/plugins/sandbox-status" "$HOME/.config/opencode/plugins/sandbox-status"
```

The three interactive UIs show `[Sandboxed]` or `[Unsandboxed]` using the
launcher's `HERDR_SANDBOX` marker. This is a visual cue, not an isolation check.
Existing sandbox homes keep their settings: if Claude's status line is missing,
merge `statusLine` from `claude/settings.json` into that sandbox home's settings
without replacing other settings.

## Minibox desktop

`minibox-one` keeps the core tools and adds a small DWM/X11 session, Alacritty
(with the shared Tokyo Night colors), and JetBrains Mono Nerd Font. It does not
install the workstation desktop bundle or enable a display manager/autologin.
The X server, input driver and AMD Mesa wrapper are supplied by Nix; the host
still supplies the kernel, amdgpu and logind/console permissions.

Apply with `./nix-update.sh --no-refresh`, then log in on a **local Linux TTY**
and run `start-minibox-desktop`. It deliberately refuses SSH/terminal-window
launches. Display `:0` must be free. Existing SSH/agent sessions are not stopped.

| Shortcut | Action |
| --- | --- |
| Super+T or Super+Shift+T | Open Alacritty |
| Super+Shift+Q | Close focused window |
| Super+H/K, Super+J/L | Previous/next window (DWM stack, not spatial focus) |
| Super+1–9 | Switch workspace/tag |
| Super+Shift+1–9 | Move window and follow |
| Super+Ctrl+1–9 | Move window without following |
| Super+Enter | Promote window to master |
| Super+Space | Switch tiled/floating layout |
| Super+Shift+Space or Super+Shift+F | Toggle floating window |
| Super+Ctrl+H/L | Resize master area |
| Alt+Shift+left/right drag | Move/resize floating window |
| Super+Ctrl+Shift+Q | End desktop session |

DWM's compiled bindings live in `nix/packages/dwm/config.h`; rebuild after edits.
`nix build .#checks.x86_64-linux.minibox-desktop` checks workspace bindings,
window closing, terminal launching and the non-TTY guard under Xvfb.

## Nanosync

Nanosync is pinned to the same upstream commit in `flake.nix` and `flake.lock`
for all three Linux hosts. Ordinary `nix-update.sh` refreshes cannot advance that
commit. To upgrade, change the pin, run `nix flake lock`, and build all three host
configurations before switching any. Deploy the same reviewed sysdef revision
with `./nix-update.sh --no-refresh` to `deisslaptop`, `desktop`, and `minibox-one`
in one maintenance window. Restart `nanosync-server.service` on minibox-one and
`nanosync.service` on all three; reopen any running desktop apps. Compare
`readlink -f ~/.nix-profile/bin/nanosync` on all three hosts and check the running
units and sync status. Don't leave a per-host binary or service override active.

The Nix package includes the CLI and desktop app; open it with
`nanosync desktop`. Upstream currently packages x86-64 Linux only; the portable
ARM example does not include it.

`nanosync.service` runs one client daemon per machine and syncs every connected
folder. Client state is `~/.nanosync` on desktop and deisslaptop. On minibox-one it
is `~/.local/share/nanosync-documents`, so pass
`--client-dir ~/.local/share/nanosync-documents` to client and desktop commands there.
Check it with `nanosync client status` or `journalctl --user -u nanosync.service`.

Folders connected before the daemon existed start paused. After the first start,
resume each one with `nanosync client vaults resume --path ~/notes`.
On a workstation that ran `nanosync-notes.service`, stop and disable that unit
before starting the daemon.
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
user who can log in over SSH. The invoking machine also needs `jq`, OpenSSH
tools, and Tailscale running and signed in. On macOS, the script can use the
CLI inside `Tailscale.app` if `tailscale` is not on `PATH`. If prompted, log in
to `desktop.trex-city.ts.net` and verify its SSH host key before accepting it.

`desktop` bootstraps the other hosts through its saved Herdr connections.
The script exchanges public keys to grant shell access between roster members,
pins their SSH host keys, and registers direct routes in the default Herdr
session. It keeps existing working routes and does not copy private keys.
Commit and push any change to `onboard-hosts.txt` so the next machine gets the
updated roster.

If a machine was offline, rerun when it's back; the reachable machines are set up
first. A changed host key or conflicting saved route needs manual review before
retrying.

The first run on a machine also asks for its Herdr label, icon and color, and
adds them to `herdr/machines.json`. Herdr's mods read these from that file and
list machines in its order. `aliases` holds OS hostnames that differ from the
Tailscale name. Commit it too, then pull on the machines where you open Herdr.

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
`desktop` and `deisslaptop`, it upgrades the existing workstation user-profile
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

## Battery measurements (Linux laptop)

The recorder measures whole-laptop battery drain and ranks process names and
systemd services by CPU time while discharging. Those two CPU lists overlap;
neither measures power per app. No arguments, file contents or network activity
are logged. Battery samples are taken every 30 seconds, and sleep, power
transitions and other gaps are excluded from the drain estimate.

```sh
capture="$HOME/.local/state/battery-monitor/$(date +%F-%H%M).jsonl"
bun scripts/battery-monitor.ts record "$capture" 10
bun scripts/battery-monitor.ts report "$capture"
```

For a day, use `1440` instead of `10`. Run it as a user service if it should
survive terminal closure. Re-running `record` with the same file and duration
resumes the same wall-clock window; a completed capture gets a sibling
`.report.txt`. Keep the laptop unplugged for representative periods. Use the
report's highest-draw windows to pick one candidate, then measure with it enabled,
disabled, and enabled again at similar brightness and workload. CPU time is a
lead, not proof; display, GPU and radio draw may dominate.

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

Run repository tests with the pinned development tools (including Lua) and
locked project dependencies, not the host's global tools:

```sh
nix develop --no-update-lock-file --command sh -c 'bun install --frozen-lockfile && bun run test'
```

Evaluation checks derivations; builds download/compile outputs without testing
login, GPU acceleration, PAM, portals, Steam, suspend or monitor behavior. A full
`nix flake check` can build large package and Home Manager closures. ARM evaluation
is not an ARM runtime test. Current validation includes full flake evaluation,
Nix linting, built shared/profile/graphics/bundle contracts, 457 Bun tests and
9 home-adoption tests. The full Bun run used the installed Bun 1.4.4; its live
Neovim test requires the temporary `/tmp/opencode` parent directory.
