#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

roster=onboard-hosts.txt
domain=trex-city.ts.net
bootstrap=desktop

fail() { printf '%s\n' "$*" >&2; exit 1; }

node() {
  set -euo pipefail
  unset HC_SESSION
  local account dir="$HOME/.ssh/herdr-onboard" operation=$1
  account=$(id -un)
  export PATH="$HOME/.nix-profile/bin:$HOME/.local/bin:/etc/profiles/per-user/$account/bin:$PATH"
  umask 077
  shift
  case "$operation" in
    prepare)
      command -v hc >/dev/null || { echo 'Herdr Core is not on PATH' >&2; return 1; }
      mkdir -p "$dir"
      if [[ ! -f "$dir/id_ed25519" ]]; then
        ssh-keygen -q -t ed25519 -N '' -C herdr-onboard -f "$dir/id_ed25519"
      fi
      [[ -r /etc/ssh/ssh_host_ed25519_key.pub ]] || {
        echo 'Expected an SSH server with /etc/ssh/ssh_host_ed25519_key.pub' >&2
        return 1
      }
      printf '%s\n' 'Host *' '  BatchMode yes' '  ConnectTimeout 6' \
        '  IdentitiesOnly yes' '  IdentityFile ~/.ssh/herdr-onboard/id_ed25519' \
        '  StrictHostKeyChecking yes' '  HostKeyAlgorithms ssh-ed25519' \
        '  UserKnownHostsFile ~/.ssh/herdr-onboard/known_hosts' \
        '  GlobalKnownHostsFile /dev/null' > "$dir/config"
      ssh-keygen -y -P '' -f "$dir/id_ed25519" | awk '$1 == "ssh-ed25519" {print $2}'
      awk '$1 == "ssh-ed25519" {print $2}' /etc/ssh/ssh_host_ed25519_key.pub
      ;;
    trust)
      local peer=$1 client_key=$2 server_key=$3 host_record existing authorized="$HOME/.ssh/authorized_keys"
      host_record="$peer ssh-ed25519 $server_key"
      touch "$dir/known_hosts" "$authorized"
      existing=$(awk -v peer="$peer" '$1 == peer' "$dir/known_hosts")
      if [[ -n "$existing" && "$existing" != "$host_record" ]]; then
        echo "Host key changed for $peer; review $dir/known_hosts before retrying" >&2
        return 1
      fi
      if [[ -z "$existing" ]]; then
        printf '%s\n' "$host_record" >> "$dir/known_hosts"
      fi
      if ! grep -Fqx -- "ssh-ed25519 $client_key herdr-onboard:$peer" "$authorized"; then
        printf '\nssh-ed25519 %s herdr-onboard:%s\n' "$client_key" "$peer" >> "$authorized"
      fi
      ;;
    list) hc machine ls --json ;;
    add) hc machine add --json --name "$1" --via "ssh -F ~/.ssh/herdr-onboard/config $2" ;;
  esac
}

run_node() {
  local host=$1
  shift
  if [[ "$host" == "$self" ]]; then
    # A child shell keeps errexit effective even when the caller handles failure.
    { declare -f node; printf 'node "$@"\n'; } | bash -s -- "$@"
  elif [[ "$host" == "$bootstrap" ]]; then
    { declare -f node; printf 'node "$@"\n'; } | ssh -S "$socket" -o BatchMode=yes "$bootstrap_target" bash -s -- "$@"
  elif [[ "$self" == "$bootstrap" ]]; then
    { declare -f node; printf 'node "$@"\n'; } | hc exec --on "$host" --timeout 25 --stdin bash -s -- "$@"
  else
    { declare -f node; printf 'node "$@"\n'; } | ssh -S "$socket" -o BatchMode=yes "$bootstrap_target" \
      "bash -c 'unset HC_SESSION; export PATH=\"\$HOME/.nix-profile/bin:\$HOME/.local/bin:/etc/profiles/per-user/\$(id -un)/bin:\$PATH\"; exec hc exec \"\$@\"' bash" \
      --on "$host" --timeout 25 --stdin bash -s -- "$@"
  fi
}

# SSH joins remote argv as shell text; pass only validated names and key blobs.
via='ssh -F ~/.ssh/herdr-onboard/config'
name_pattern='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
user_pattern='^[a-z_][a-z0-9_-]*$'
key_pattern='^[A-Za-z0-9+/]{68}$'
[[ $# == 0 ]] || fail 'Usage: ./onboard.sh'
unset HC_SESSION
export PATH="$HOME/.nix-profile/bin:$HOME/.local/bin:$PATH"
for tool in tailscale jq hc ssh ssh-keygen; do
  command -v "$tool" >/dev/null || fail "Required tool not found: $tool"
done
self_dns=$(tailscale status --json | jq -er '.Self.DNSName | rtrimstr(".")')
self=${self_dns%%.*}
self_user=$(id -un)
[[ "$self_dns" == "$self.$domain" && "$self" =~ $name_pattern && "$self_user" =~ $user_pattern ]] ||
  fail "Expected a machine on $domain with a valid SSH username; got $self_user@$self_dns"

hosts=() users=() client_keys=() server_keys=() routes=()
enrolled=false bootstrap_target=
while read -r host user extra || [[ -n "$host$user$extra" ]]; do
  [[ -z "$host" || "$host" == \#* ]] && continue
  [[ "$host" =~ $name_pattern && "$user" =~ $user_pattern && -z "$extra" ]] || fail "Invalid roster entry: $host $user $extra"
  for existing in "${hosts[@]+${hosts[@]}}"; do
    [[ "$host" != "$existing" ]] || fail "Duplicate roster entry: $host"
  done
  hosts+=("$host") users+=("$user")
  if [[ "$host" == "$self" ]]; then
    [[ "$user" == "$self_user" ]] || fail "Roster expects $user on $self, not $self_user"
    enrolled=true
  fi
  if [[ "$host" == "$bootstrap" ]]; then bootstrap_target="$user@$bootstrap.$domain"; fi
done < "$roster"
[[ -n "$bootstrap_target" ]] || fail "Missing $bootstrap from $roster"

if [[ "$self" != "$bootstrap" ]]; then
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/herdr-onboard.XXXXXX")
  socket="$scratch/ssh"
  cleanup() {
    if [[ -S "$socket" ]]; then ssh -S "$socket" -O exit "$bootstrap_target" >/dev/null; fi
    rmdir "$scratch"
  }
  trap cleanup EXIT
  if [[ ! -f "$HOME/.ssh/herdr-onboard/config" ]] ||
     ! ssh -F "$HOME/.ssh/herdr-onboard/config" -MfN -S "$socket" "$bootstrap_target"; then
    ssh -o ConnectTimeout=10 -M -fN -S "$socket" "$bootstrap_target" || fail "Cannot log in to $bootstrap_target"
  fi
fi
if [[ "$enrolled" == false ]]; then
  printf '\n%s %s\n' "$self" "$self_user" >> "$roster"
  hosts+=("$self") users+=("$self_user")
  printf 'Enrolled %s in %s; commit and push the roster change.\n' "$self" "$roster"
fi

failed=0
for index in "${!hosts[@]}"; do
  host=${hosts[index]}
  if keys=$(run_node "$host" prepare) && [[ "$keys" == *$'\n'* ]]; then
    client=${keys%%$'\n'*} server=${keys#*$'\n'}
    if [[ "$client" =~ $key_pattern && "$server" =~ $key_pattern ]]; then
      client_keys[index]=$client server_keys[index]=$server
      continue
    fi
  fi
  printf 'Could not prepare %s; its routes will need a rerun.\n' "$host" >&2
  failed=1
done

for source in "${!client_keys[@]}"; do
  for dest in "${!client_keys[@]}"; do
    [[ "$source" != "$dest" ]] || continue
    peer=${hosts[dest]}.$domain
    if run_node "${hosts[source]}" trust "$peer" "${client_keys[dest]}" "${server_keys[dest]}"; then
      routes[source * ${#hosts[@]} + dest]=ready
    else
      printf 'Could not set up SSH trust on %s for %s.\n' "${hosts[source]}" "$peer" >&2
      failed=1
    fi
  done
done

for source in "${!client_keys[@]}"; do
  host=${hosts[source]}
  if ! machines=$(run_node "$host" list) || ! jq -e '.machines | type == "array"' <<< "$machines" >/dev/null; then
    printf 'Cannot read Herdr routes on %s.\n' "$host" >&2
    failed=1
    continue
  fi
  for dest in "${!client_keys[@]}"; do
    route=$((source * ${#hosts[@]} + dest))
    reverse=$((dest * ${#hosts[@]} + source))
    [[ "${routes[route]:-}" == ready && "${routes[reverse]:-}" == ready ]] || continue
    peer=${hosts[dest]}
    target=${users[dest]}@$peer.$domain
    existing=$(jq -c --arg peer "$peer" '[.machines[] | select(.name == $peer)]' <<< "$machines")
    if [[ "$existing" == '[]' ]]; then
      if ! run_node "$host" add "$peer" "$target"; then
        printf 'Could not register %s -> %s.\n' "$host" "$peer" >&2
        failed=1
      fi
    elif ! jq -e --arg via "$via $target" --arg target "$target" --arg short "${users[dest]}@$peer" '
      length == 1 and (.[0] | (.via and .target == $via) or
        (.via == false and .state == "connected" and (.target == $target or .target == $short)))' <<< "$existing" >/dev/null; then
      printf 'Existing Herdr entry %s on %s conflicts or is disconnected; review it and rerun.\n' "$peer" "$host" >&2
      failed=1
    fi
  done
done

if (( failed )); then fail 'Onboarding was incomplete. Resolve the reported failures and rerun.'; fi
printf 'Herdr onboarding complete for %s.\n' "${hosts[*]}"
