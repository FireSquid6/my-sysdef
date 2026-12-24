#!/usr/bin/env bash
# Gate automatic inactivity actions, NOT manual locking or suspend protection.
# Evaluate power at timeout time so plugging/unplugging needs no daemon restart.
set -euo pipefail
case "${1:-}" in
  lock|screens-off|low-power-off|low-power-resume) ;;
  *) echo 'Usage: hypridle-battery.sh lock|screens-off|low-power-off|low-power-resume' >&2; exit 2 ;;
esac

if [[ $1 == low-power-* ]]; then
  [[ $(hostname -s) == deisslaptop && -n ${XDG_RUNTIME_DIR:-} && -n ${HYPRLAND_INSTANCE_SIGNATURE:-} ]] || exit 0
  marker="$XDG_RUNTIME_DIR/sysdef-low-power-blank-${HYPRLAND_INSTANCE_SIGNATURE//[^a-zA-Z0-9_-]/_}"
  if [[ $1 == low-power-resume ]]; then
    [[ -f $marker ]] || exit 0
    rm -- "$marker"
    exec bash "${BASH_SOURCE[0]%/*}/monitor-power.sh" resume
  fi
fi

power_dir=${SYSDEF_POWER_SUPPLY_DIR:-/sys/class/power_supply}
on_battery=false
for supply in "$power_dir"/*; do
  [[ -r $supply/type ]] || continue
  type=$(<"$supply/type")
  # Ignore mouse/headset batteries; they do not power the computer.
  if [[ -r $supply/scope && $(<"$supply/scope") == Device ]]; then continue; fi
  if [[ $type == Battery ]]; then
    if [[ -r $supply/present && $(<"$supply/present") == 0 ]]; then continue; fi
    if [[ -r $supply/status && $(<"$supply/status") == Discharging ]]; then
      on_battery=true
    fi
  elif [[ -r $supply/online && $(<"$supply/online") == 1 ]]; then
    # External power wins even if battery status has not updated yet.
    exit 0
  fi
done
# Desktops, charging/full batteries, and unknown state do not idle-lock/blank.
$on_battery || exit 0
case "$1" in
  lock) exec loginctl lock-session ;;
  screens-off) exec hyprctl dispatch 'hl.dsp.dpms({ action = "disable" })' ;;
  low-power-off)
    if timeout 2 ags request -i "${SYSDEF_AGS_INSTANCE:-sysdef}" low-power | jq -e '.ok == true and .value == true' >/dev/null; then
      # Pair the early blank with a wake even if AC is connected before activity resumes.
      : > "$marker"
      hyprctl dispatch 'hl.dsp.dpms({ action = "disable" })'
    fi ;;
esac
