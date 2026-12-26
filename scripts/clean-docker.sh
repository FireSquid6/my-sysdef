#!/usr/bin/env bash
set -euo pipefail

running=$(docker ps -q)
if [[ -n "$running" ]]; then
  docker ps --format '  {{.Names}} ({{.Image}})'
  if [[ "${1:-}" == "--all" ]]; then
    read -r -p "Stop and remove these running containers too? [y/N] " answer
    [[ "$answer" == [yY] ]] || exit 1
    xargs -r docker stop <<<"$running"
  else
    echo "Keeping these running containers; pass --all to stop and remove them too."
  fi
fi

docker container prune -f
docker image prune -f
