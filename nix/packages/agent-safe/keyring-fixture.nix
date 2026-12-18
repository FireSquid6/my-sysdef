{ pkgs, bun, gh ? pkgs.gh }:
assert gh.version == "2.93.0";
assert bun.version == "1.4.4";
pkgs.runCommand "agent-safe-keyring-fixture" { nativeBuildInputs = [ pkgs.makeWrapper ]; } ''
  mkdir -p "$out/lib" "$out/bin" "$out/share"
  cp ${../../../scripts/agent-safe/github/keyring-fixture.ts} "$out/lib/keyring-fixture.ts"
  cp ${../../../scripts/agent-safe/github/keyring-fixture.py} "$out/lib/keyring-fixture.py"
  cp ${../../../scripts/agent-safe/github/bounds.ts} "$out/lib/bounds.ts"
  printf '%s\n' '# Inert fixture configuration.' > "$out/share/bunfig.toml"
  cat > "$out/share/tools.json" <<EOF
  ${builtins.toJSON {
    env = "${pkgs.coreutils}/bin/env";
    bun = "${bun}/bin/bun";
    gh = "${gh}/bin/gh";
    python = "${pkgs.python3}/bin/python3";
    dbus = "${pkgs.dbus}/bin/dbus-daemon";
    gdbus = "${pkgs.glib.bin}/bin/gdbus";
    keyring = "${pkgs.gnome-keyring}/bin/gnome-keyring-daemon";
    secretTool = "${pkgs.libsecret}/bin/secret-tool";
    systemdRun = "${pkgs.systemd}/bin/systemd-run";
    systemctl = "${pkgs.systemd}/bin/systemctl";
  }}
  EOF
  makeWrapper ${pkgs.coreutils}/bin/env "$out/bin/agent-safe-keyring-fixture" \
    --chdir / --add-flags "-i HOME=/nonexistent PATH= LANG=C.UTF-8 ${bun}/bin/bun --no-env-file --config=$out/share/bunfig.toml $out/lib/keyring-fixture.ts $out/share/tools.json"
''
