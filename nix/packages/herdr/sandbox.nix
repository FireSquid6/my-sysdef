{ pkgs, source }:
let
  inherit (pkgs) lib;
  src = "${source}/sandbox";
  bun = lib.getExe pkgs.bun;
  nodeModules = pkgs.stdenvNoCC.mkDerivation {
    pname = "herdr-sandbox-node-modules";
    version = "0.1.0";
    inherit src;
    nativeBuildInputs = [ pkgs.bun ];
    dontConfigure = true;
    dontFixup = true;
    buildPhase = ''
      runHook preBuild
      export HOME="$TMPDIR/home" BUN_INSTALL_CACHE_DIR="$TMPDIR/cache"
      bun --no-env-file install --frozen-lockfile --production --ignore-scripts --no-progress
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -R node_modules "$out/"
      runHook postInstall
    '';
    outputHashMode = "recursive";
    outputHash = "sha256-CM5NCILCnZRb6owGt0XQLeEOCLo0TVzZ9egeFwYH3k8=";
  };
  # Scope the docker-archive import exception to the sandbox's Podman store.
  policy = pkgs.writeText "sandbox-policy.json" (
    builtins.toJSON {
      default = [ { type = "reject"; } ];
      transports.docker-archive."" = [ { type = "insecureAcceptAnything"; } ];
    }
  );
  runtimePath = lib.makeBinPath [
    pkgs.coreutils
    pkgs.git
    pkgs.nix
    pkgs.podman
  ];
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "herdr-sandbox";
  version = "0.1.0";
  inherit src;
  patches = [ ./sandbox-profile-link.patch ];
  nativeBuildInputs = [ pkgs.bun ];
  dontConfigure = true;
  buildPhase = ''
    runHook preBuild
    ln -s ${nodeModules}/node_modules node_modules
    substituteInPlace broker.ts \
      --replace-fail 'join(hostHome(), ".local/bin/sandbox")' "\"$out/bin/sandbox\""
    bun --no-env-file build --target=bun launch.ts --outfile launch.js
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    root="$out/libexec/herdr-sandbox"
    mkdir -p "$root" "$out/bin"
    cp -R ${../../../sandbox/default} "$root/default"
    cp build-profile.sh client.cjs image.nix launch.js "$root/"
    substituteInPlace "$root/build-profile.sh" \
      --replace-fail '"$state/tools/bin/bun"' '${bun}' \
      --replace-fail '"$state/launch.js"' "$root/launch.js" \
      --replace-fail '"$state/image.nix"' "$root/image.nix" \
      --replace-fail '"$state/tools/bin/podman"' '${lib.getExe pkgs.podman}' \
      --replace-fail 'path:$config#sandbox-tools' 'path:$(realpath -e -- "$config")#sandbox-tools'
    cat > "$out/bin/sandbox" <<EOF
    #!${pkgs.runtimeShell}
    set -eu
    export PATH="${runtimePath}:\$PATH"
    state="\$HOME/.local/state/sandbox"
    export XDG_CONFIG_HOME="\$state/config" XDG_DATA_HOME="\$state/data"
    if [[ \''${1-} == build ]]; then
      shift
      if [[ \$EUID != 0 && \$# -le 1 && \''${1-default} =~ ^[a-z][a-z0-9-]{0,31}\$ ]]; then
        umask 077
        config="\$HOME/.config/sandbox/default"
        if [[ \''${1-default} == default && ! -L \$HOME/.config/sandbox && ! -e \$config && ! -L \$config ]]; then
          mkdir -p -- "\$(dirname -- "\$config")"
          mkdir -- "\$config"
          install -m 0600 -- "$root/default/"{flake.nix,flake.lock,profile.yaml} "\$config/"
        fi
        mkdir -p -- "\$XDG_CONFIG_HOME/containers"
        if [[ ! -e \$XDG_CONFIG_HOME/containers/policy.json && ! -L \$XDG_CONFIG_HOME/containers/policy.json ]]; then
          install -m 0600 -- ${policy} "\$XDG_CONFIG_HOME/containers/policy.json"
        fi
      fi
      exec ${pkgs.runtimeShell} "$root/build-profile.sh" "\$@"
    fi
    # Bun consumes the first -- after the script.
    exec ${bun} --no-env-file "$root/launch.js" -- "\$@"
    EOF
    chmod +x "$out/bin/sandbox"
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR/home"
    "$out/bin/sandbox" --help | grep -F 'Usage: sandbox'
    test ! -e "$HOME"
    mkdir -p "$HOME/.config/sandbox/default"
    cp "$out/libexec/herdr-sandbox/default/profile.yaml" "$HOME/.config/sandbox/default/"
    "$out/bin/sandbox" --check-profile default
    mkdir -p "$HOME/sysdef"
    mv "$HOME/.config/sandbox" "$HOME/sysdef/sandbox"
    ln -s "$HOME/sysdef/sandbox" "$HOME/.config/sandbox"
    "$out/bin/sandbox" --check-profile default
    ln -s default "$HOME/sysdef/sandbox/other"
    if "$out/bin/sandbox" --check-profile other; then exit 1; fi
    mv "$HOME/sysdef/sandbox/default/profile.yaml" "$HOME/saved.yaml"
    ln -s "$HOME/saved.yaml" "$HOME/sysdef/sandbox/default/profile.yaml"
    if "$out/bin/sandbox" --check-profile default; then exit 1; fi
    mv -f "$HOME/saved.yaml" "$HOME/sysdef/sandbox/default/profile.yaml"
    mv "$HOME/sysdef/sandbox" "$HOME/unrelated"
    ln -sfn "$HOME/unrelated" "$HOME/.config/sandbox"
    if "$out/bin/sandbox" --check-profile default; then exit 1; fi
    runHook postInstallCheck
  '';
  meta = {
    description = "Run agents in a rootless Podman container with Herdr integration";
    homepage = "https://github.com/FireSquid6/herdr-forks/tree/main/sandbox";
    mainProgram = "sandbox";
    platforms = [ "x86_64-linux" ];
  };
}
