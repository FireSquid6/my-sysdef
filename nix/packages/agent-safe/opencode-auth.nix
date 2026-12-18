{ pkgs, bun }:
let
  pin = builtins.fromJSON (builtins.readFile ./opencode-auth/source.json);
  nativeBwrap = builtins.fromJSON (builtins.readFile ./opencode-auth/native-bwrap.json);
  nativeLauncher = pkgs.writeShellScript "agent-safe-validated-native-bwrap" ''
    test ! -L ${nativeBwrap.path}
    test "$(${pkgs.coreutils}/bin/stat -c %u ${nativeBwrap.path})" = ${toString nativeBwrap.owner}
    test "$(${pkgs.coreutils}/bin/stat -c %a ${nativeBwrap.path})" = 755
    printf '%s  %s\n' '${nativeBwrap.sha256}' '${nativeBwrap.path}' | ${pkgs.coreutils}/bin/sha256sum --status -c -
    exec ${nativeBwrap.path} "$@"
  '';
  source = pkgs.fetchFromGitHub { inherit (pin) owner repo rev hash; };
  dependencies = pkgs.callPackage (source + "/nix/node_modules.nix") {
    inherit bun;
    inherit (pin) rev;
    hash = pin.nodeModules.${pkgs.stdenv.hostPlatform.system};
  };
  native = (import ./clients.nix { inherit pkgs; }).opencode;
  runtime = pkgs.runCommand "agent-safe-opencode-core-${pin.version}" { } ''
    mkdir -p "$out"
    cp -R ${source}/. "$out/"
    chmod -R u+w "$out"
    cp -R ${dependencies}/. "$out/"
  '';
in
assert bun.version == pin.bunVersion;
pkgs.runCommand "agent-safe-opencode-auth-${pin.version}" {
  nativeBuildInputs = [ pkgs.makeWrapper ];
  outputs = [ "out" "fixture" ];
  passthru = { inherit source dependencies runtime nativeBwrap; inherit (pin) rev; };
  meta.platforms = builtins.attrNames pin.nodeModules;
} ''
  for root in "$out" "$fixture"; do
    mkdir -p "$root/lib/auth" "$root/lib/linux" "$root/bin" "$root/share/agent-safe-opencode-auth"
    cp -R ${../../../scripts/agent-safe/opencode-auth} "$root/lib/opencode-auth"
    chmod -R u+w "$root/lib/opencode-auth"
    mkdir -p "$root/lib/opencode-auth/node_modules/@opencode"
    for package in core util; do
      ln -s ${runtime}/packages/$package "$root/lib/opencode-auth/node_modules/@opencode/$package"
    done
    ln -s ${runtime}/packages/core/node_modules/effect "$root/lib/opencode-auth/node_modules/effect"
    cp ${../../../scripts/agent-safe/auth/transport.ts} "$root/lib/auth/transport.ts"
    cp ${../../../scripts/agent-safe/auth/tls-relay.ts} "$root/lib/auth/tls-relay.ts"
    cp ${../../../scripts/agent-safe/auth/pipe-transport.ts} "$root/lib/auth/pipe-transport.ts"
    cp ${../../../scripts/agent-safe/linux/cgroups.py} "$root/lib/linux/cgroups.py"
    cp ${../../../scripts/agent-safe/linux/isolation.py} "$root/lib/linux/isolation.py"
    printf '%s\n' '# Immutable inert Bun configuration; no preloads or project discovery.' > "$root/share/agent-safe-opencode-auth/bunfig.toml"
    kind=production
    entry=entry.ts
    if [ "$root" = "$fixture" ]; then kind=fixture; entry=fixture-entry.ts; fi
    printf '%s\n' '#!${pkgs.bash}/bin/bash -p' \
      'test "$#" -eq 0 || exit 64' 'cd /' \
      "exec ${pkgs.coreutils}/bin/env -i HOME=/nonexistent PATH= ${bun}/bin/bun --no-env-file --config='$root/share/agent-safe-opencode-auth/bunfig.toml' '$root/lib/opencode-auth/$entry'" \
      > "$root/bin/agent-safe-opencode-auth-worker"
    chmod 755 "$root/bin/agent-safe-opencode-auth-worker"
    printf '{"schema":1,"kind":"%s","bun":"%s","bunfig":"%s","workerBinary":"%s","bootstrap":"%s","controller":"%s"}\n' \
      "$kind" '${bun}/bin/bun' "$root/share/agent-safe-opencode-auth/bunfig.toml" "$root/bin/agent-safe-opencode-auth-worker" \
      "$root/lib/opencode-auth/supervisor.py" "$root/lib/opencode-auth/controller.ts" \
      > "$root/share/agent-safe-opencode-auth/runtime.json"
    makeWrapper ${bun}/bin/bun "$root/bin/agent-safe-opencode-auth-fixture" \
      --chdir / --add-flags "--no-env-file --config=$root/share/agent-safe-opencode-auth/bunfig.toml $root/lib/opencode-auth/fixture.ts"
    if [ "$kind" = production ]; then
      makeWrapper ${nativeLauncher} "$root/bin/agent-safe-opencode-auth-native-fixture" \
        --add-flags "--unshare-all --die-with-parent --new-session --ro-bind /nix/store /nix/store --proc /proc --dev /dev --tmpfs /tmp --dir /home --dir /etc --clearenv --setenv HOME /home" \
        --add-flags "--setenv AGENT_SAFE_OC_FIXTURE_NATIVE ${native}/bin/opencode" \
        --add-flags "--setenv AGENT_SAFE_OC_FIXTURE_OPENSSL ${pkgs.openssl}/bin/openssl" \
        --add-flags "--setenv AGENT_SAFE_OC_FIXTURE_WORKER $root/bin/agent-safe-opencode-auth-worker" \
        --add-flags "${bun}/bin/bun --no-env-file --config=$root/share/agent-safe-opencode-auth/bunfig.toml $root/lib/opencode-auth/native-fixture.ts"
    fi
  done
''
