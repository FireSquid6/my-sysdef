{ pkgs, home }:
let
  dwm = pkgs.lib.findFirst (p: (p.pname or "") == "dwm") null home.home.packages;
  launcher = pkgs.lib.findFirst (p: p.name == "start-minibox-desktop") null home.home.packages;
in
assert dwm != null;
assert pkgs.lib.any (p: (p.pname or "") == "adm") home.home.packages;
assert home.xsession.enable;
assert home.fonts.fontconfig.enable;
assert home.programs.alacritty.enable;
assert pkgs.lib.hasInfix "/dev/tty1" home.programs.bash.profileExtra;
assert pkgs.lib.hasInfix "SSH_CONNECTION" home.programs.bash.profileExtra;
assert pkgs.lib.hasInfix "/bin/alacritty &" home.xsession.initExtra;
assert pkgs.lib.all (name:
  home.systemd.user.services.${name}.Install.WantedBy == [ "default.target" ]
) [
  "nanosync-server" "nanosync" "noteview"
  "postgresql" "simplex-chat" "webfs" "wttr-in" "service-display" "herdr-core"
  "hermes-dashboard" "hermes-gateway" "openchamber" "notes-assistant"
];
assert !(home.systemd.user.services ? obsidian-sync);
assert pkgs.lib.all (service:
  let command = toString (service.Service.ExecStart or ""); in
  !(pkgs.lib.hasInfix "0.0.0.0" command || pkgs.lib.hasInfix "--lan" command || pkgs.lib.hasInfix "10.1.91." command)
) (builtins.attrValues home.systemd.user.services);
assert !(home.systemd.user.services ? vaultwarden);
assert !(home.systemd.user.services ? nanosync-notes || home.systemd.user.services ? nanosync-documents);
assert pkgs.lib.hasInfix "/bin/nanosync client daemon --client-dir " (toString home.systemd.user.services.nanosync.Service.ExecStart);
assert home.systemd.user.services.cfbdb-backup.Unit.Requires == [ "postgresql.service" ];
assert pkgs.lib.hasPrefix "/nix/store/" (builtins.head home.systemd.user.services.cfbdb-backup.Service.ExecStart);
assert home.systemd.user.timers.cfbdb-backup.Timer.OnCalendar == "*-*-* 03:00:00 America/Chicago";
assert home.systemd.user.timers.cfbdb-backup.Timer.Persistent;
assert home.systemd.user.timers.cfbdb-backup.Install.WantedBy == [ "timers.target" ];
assert home.systemd.user.services.webfs.Service.LoadCredential == [ "password.hash:/home/firesquid/.config/webfs/password.hash" ];
pkgs.runCommand "minibox-desktop-smoke"
  {
    nativeBuildInputs = [
      pkgs.xorg.xorgserver
      pkgs.xorg.xwininfo
      pkgs.xorg.xprop
      pkgs.xdotool
      home.programs.alacritty.package
    ];
    FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.nerd-fonts.jetbrains-mono ]; };
  }
  ''
    export HOME="$TMPDIR/home" LIBGL_ALWAYS_SOFTWARE=1
    mkdir -p "$HOME"
    if ${launcher}/bin/start-minibox-desktop >launcher.log 2>&1; then exit 1; fi
    grep -q 'local Linux TTY' launcher.log
    grep -Fq 'tags[] = { "1" }' ${../packages/dwm/config.h}

    mkfifo display-ready wm-ready
    Xvfb -noreset -displayfd 3 -screen 0 800x600x24 3>display-ready >xvfb.log 2>&1 &
    server=$!
    trap 'kill "$server" "''${wm:-}" "''${monitor:-}" "''${terminalPid:-}" 2>/dev/null || true' EXIT
    read -r display <display-ready
    export DISPLAY=:$display

    xprop -root -f _NET_SUPPORTING_WM_CHECK 32c -set _NET_SUPPORTING_WM_CHECK 0
    stdbuf -oL xprop -root -spy _NET_SUPPORTING_WM_CHECK >wm-ready &
    monitor=$!
    ${dwm}/bin/dwm >dwm.log 2>&1 &
    wm=$!
    while IFS= read -r property; do
      case "$property" in *'window id'*) break ;; esac
    done <wm-ready
    kill "$monitor"
    wait "$monitor" || true

    alacritty --title sysdef-terminal >terminal.log 2>&1 &
    terminalPid=$!
    terminal=$(xdotool search --sync --name '^sysdef-terminal$' | head -n1)
    xdotool windowmap --sync "$terminal"
    xdotool windowfocus --sync "$terminal"
    xwininfo -id "$terminal" | grep -Eq 'Width: +796$'
    xwininfo -id "$terminal" | grep -Eq 'Height: +596$'
    xdotool key --clearmodifiers super+shift+q
    wait "$terminalPid"
    xdotool key --clearmodifiers super+ctrl+shift+q
    wait "$wm"
    touch "$out"
  ''
