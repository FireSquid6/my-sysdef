# mac-mini: standalone Home Manager

`firesquid@mac-mini` is the Apple Silicon Mac mini (`aarch64-darwin`), named
for its Tailscale identity rather than the output of `hostname -s`. The
persistent checkout is `/Users/firesquid/sysdef`. This profile owns user
packages and selected files only: no nix-darwin, macOS defaults, launch agents,
Homebrew changes, or hostname changes.

The profile includes the portable development/utility groups (including Git,
GitHub CLI, Node, wget, and Docker clients but no VM/daemon), Alacritty, Kitty,
JetBrains Mono Nerd Font, and Nix-installed Pi, Claude Code, OpenCode, and
Hermes CLI. Home Manager links the
Nix app bundles under `~/Applications/Home Manager Apps` without replacing
native apps. The existing native Herdr app stays installed and uses the shared
Herdr configuration. Agent credentials, sessions, caches, plugin install state,
and unrelated configuration stay local.

Alacritty and Kitty start Fish. The managed Fish environment includes the
sysdef scripts directory and Nix tools even for noninteractive commands.
Editable files include the Bash and Fish settings, Git, Vim, Neovim, tmux,
Zellij, Starship, Yazi, Lazygit, Alacritty, Kitty, and the agent and Herdr
settings. macOS still owns the account login shell; Zsh startup files are not
managed.
Herdr notifications on macOS use Notification Center without Linux's click-to-
focus action; Herdr's file picker falls back to its own preview when no
supported Neovim socket is found. Hyprland, AGS, X11/Wayland tools, legacy Linux
session files and the Linux-only Nanosync package are not part of this profile.
macOS still handles wallpaper and manages native tools such as Tailscale.

## First adoption (run as `firesquid`, not with sudo)

From the checkout, after the new Nix files are tracked by Git:

```sh
export NIX_CONFIG="${NIX_CONFIG:-}
extra-experimental-features = nix-command flakes"
nix build --no-link --no-update-lock-file .#checks.aarch64-darwin.home-firesquid-mac-mini
python3 scripts/prepare-home.py --configuration firesquid@mac-mini
```

Read the preview before allowing any changes. Compare existing Pi and Herdr
settings against the shared files, preserve required local customizations, and
coordinate a maintenance window so an active process cannot rewrite files
mid-migration. Do not stop live Herdr sessions or agents to rush adoption. When
ready, re-run the preview and use `--apply` only after reviewing the actions.
It moves conflicts into a private journaled backup; it does not activate. See
[home migration and rollback](nix-migration.md) for details. Then run:

```sh
./nix-update.sh --host mac-mini
```

This command always builds before switching and uses the existing lock file.
It does not infer macOS from the local hostname. Update and review the lock file
separately if desired. Keep Homebrew installed as a fallback until the Nix
versions are verified. In particular, check `type -a git gh node wget pi`.

## Expose the profile to GUI apps launched with a Zsh login environment

Append this snippet to `~/.zprofile` **after** any Homebrew setup. This is a
manual opt-in: Herdr captures a noninteractive login environment, which does
not read `~/.zshrc`. Keep interactive prompt and hook setup in `~/.zshrc`.

```zsh
if [[ -r "$HOME/.nix-profile/etc/profile.d/hm-session-vars.sh" ]]; then
  source "$HOME/.nix-profile/etc/profile.d/hm-session-vars.sh"
fi
typeset -U path
path=("$HOME/.nix-profile/bin" /nix/var/nix/profiles/default/bin "${path[@]}")
```

For regular flake use, add `extra-experimental-features = nix-command flakes` to
`~/.config/nix/nix.conf` (preserve any existing settings).

Check both Fish and the Zsh login environment with
`fish -lc 'command -v worktree.ts bun fzf gh lazygit gh-dash'` and
`zsh -lc 'command -v worktree.ts bun fzf gh lazygit gh-dash'`. Already-running
GUI processes keep their old environment until relaunched.
Check editor startup, terminal fonts and colors, agent settings/auth, and
notifications separately from the build.

## Rollback

If there is a prior Home Manager generation, list it with
`nix run .#home-manager -- generations` and run its `activate` script. If this
was the first generation, see the migration guide's first-switch recovery
instructions instead. In both cases, restore unrelated pre-adoption files
from the private backup journal only after clearing the managed destinations.
Remove the manual zsh snippet if abandoning this profile. No Brew reinstall or
OS rollback is needed.
