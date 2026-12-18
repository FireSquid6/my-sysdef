{
  pkgs,
  bun,
  gh ? pkgs.gh,
  basePackage,
}:
assert gh.version == "2.93.0";
assert bun.version == "1.4.4";
pkgs.runCommand "agent-safe-github-native-fixture"
  {
    nativeBuildInputs = [ pkgs.openssl ];
  }
  ''
    mkdir -p "$out/lib" "$out/bin" "$out/share" "$out/test" "$out/scripts"
    cp -r ${basePackage}/lib/agent-safe "$out/lib/agent-safe"
    ln -s ${basePackage}/lib/node_modules "$out/lib/node_modules"
    chmod -R u+w "$out/lib"
    cp ${../../../scripts/agent-safe/github/service.ts} "$out/lib/agent-safe/github/service.ts"
    cp ${../../../scripts/agent-safe/github/fixtures/native-preload.ts} "$out/lib/agent-safe/github/fixtures/native-preload.ts"
    cp ${../../../scripts/agent-safe/github/fixtures/native-fixture.ts} "$out/lib/agent-safe/github/fixtures/native-fixture.ts"
    cp ${../../../scripts/agent-safe/github/fixtures/native-control.ts} "$out/lib/agent-safe/github/fixtures/native-control.ts"
    cp ${../../../scripts/agent-safe/github/fixtures/native-gh.py} "$out/lib/agent-safe/github/fixtures/native-gh.py"
    substituteInPlace "$out/lib/agent-safe/github/fixtures/native-gh.py" \
      --replace-fail '@python@' '${pkgs.python3}/bin/python3' \
      --replace-fail '@gh@' '${gh}/bin/gh' \
      --replace-fail '@ca@' "$out/share/cert.pem"
    # Only this private output imports the preload; production source/composition is unchanged.
    substituteInPlace "$out/lib/agent-safe/github/host-worker.ts" \
      --replace-fail 'import { GithubBroker' 'import "./fixtures/native-preload"; import { GithubBroker'
    ln -s ../lib/agent-safe "$out/scripts/agent-safe"
    cp ${../../../test/agent-safe-github-native.test.ts} "$out/test/agent-safe-github-native.test.ts"
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
      -subj /CN=api.github.com -addext subjectAltName=DNS:api.github.com \
      -keyout "$out/share/key.pem" -out "$out/share/cert.pem" 2>/dev/null
    cat > "$out/bin/gh" <<EOF
    #!${pkgs.runtimeShell}
    set -eu
    exec ${pkgs.python3}/bin/python3 -I -S "$out/lib/agent-safe/github/fixtures/native-gh.py" "\$@"
    EOF
    chmod +x "$out/bin/gh"
    printf '{"gh":"%s/bin/gh","ca":"%s/share/cert.pem"}\n' "$out" "$out" > "$out/lib/agent-safe/github/fixtures/native-settings.json"
    cp ${basePackage}/share/agent-safe/host-tools.json "$out/share/base-tools.json"
    cat > "$out/bin/test-native" <<EOF
    #!${pkgs.runtimeShell}
    exec ${pkgs.coreutils}/bin/env -i PATH= HOME=/nonexistent LANG=C.UTF-8 ${bun}/bin/bun --no-env-file --config=/dev/null test "$out/test/agent-safe-github-native.test.ts" --timeout 0
    EOF
    chmod +x "$out/bin/test-native"
  ''
