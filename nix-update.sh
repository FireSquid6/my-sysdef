#!/usr/bin/env bash
# Update this host's Nix applications and user configuration.
# Optional build flags: ./nix-update.sh --max-jobs 2 --cores 20
# Apply local fixes using existing pinned inputs: ./nix-update.sh --no-refresh
# On the Mac, select the host explicitly: ./nix-update.sh --host mac-mini
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$PATH"

configuration=
refresh=true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-refresh) refresh=false; shift ;;
    --host)
      if [[ ${2:-} != mac-mini ]]; then
        echo 'Usage: ./nix-update.sh --host mac-mini [Nix build flags]' >&2
        exit 1
      fi
      if [[ $(uname -sm) != 'Darwin arm64' ]]; then
        echo 'mac-mini requires a native Apple Silicon macOS shell.' >&2
        exit 1
      fi
      configuration=firesquid@mac-mini
      refresh=false
      export NIX_CONFIG="${NIX_CONFIG:-}"$'\nextra-experimental-features = nix-command flakes'
      shift 2 ;;
    *) break ;;
  esac
done
if [[ -z "$configuration" ]]; then
  host=$(hostname -s)
  case "$host" in
    desktop) profile=desktop-apps ;;
    deisslaptop) profile=deisslaptop-apps ;;
    minibox-one) configuration=firesquid@minibox-one ;;
    *) echo "No profile for $host; review nix/hosts.nix (use --host mac-mini on the Mac)." >&2; exit 1 ;;
  esac
fi

if [[ "$configuration" == firesquid@mac-mini ]]; then
  set -- --no-update-lock-file "$@"
elif [[ "$refresh" == true ]]; then
  nix flake update
fi
if [[ "$configuration" == firesquid@minibox-one ]]; then
  nix build --no-link "$@" .#herdr-core
fi
if [[ -n "$configuration" ]]; then
  nix build --no-link "$@" ".#homeConfigurations.\"$configuration\".activationPackage"
  nix run "$@" .#home-manager -- switch --flake ".#$configuration" "$@"
  if [[ "$configuration" == firesquid@minibox-one ]]; then
    nix build "$@" --profile "$HOME/.local/state/nix/profiles/herdr-core" .#herdr-core
  fi
else
  nix build --no-link "$@" ".#$profile"
  nix profile upgrade "$@" "$profile"
fi

if [[ -d "$HOME/.local/share/applications" ]] && command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$HOME/.local/share/applications"
fi

echo "Nix update complete. Reopen apps normally to use the new builds."
if [[ "$configuration" != firesquid@mac-mini ]]; then
  echo "Services and the compositor keep running their current code until intentionally restarted."
fi
