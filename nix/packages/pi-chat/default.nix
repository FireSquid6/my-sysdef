{ pkgs, src }:
let
  inherit (pkgs) lib;
  nodeModules = pkgs.stdenvNoCC.mkDerivation {
    pname = "pi-chat-node-modules";
    version = "0.1.0";
    inherit src;
    nativeBuildInputs = [ pkgs.bun ];
    dontConfigure = true;
    dontFixup = true;
    buildPhase = ''
      runHook preBuild
      export HOME="$TMPDIR/home"
      export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
      mkdir -p "$HOME"
      bun install --frozen-lockfile --ignore-scripts --no-progress --cpu="*" --os="*"
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -R node_modules "$out/"
      for workspace in packages/*; do
        if [ -d "$workspace/node_modules" ]; then
          mkdir -p "$out/$workspace"
          cp -R "$workspace/node_modules" "$out/$workspace/"
        fi
      done
      runHook postInstall
    '';
    outputHashAlgo = "sha256";
    outputHashMode = "recursive";
    outputHash = "sha256-qdJLMgMwzHd7kDbWbhb3ZSMkYHePy827qPmlKIw5ZTs=";
  };
in
pkgs.stdenv.mkDerivation {
  pname = "pi-chat";
  version = "0.1.0";
  inherit src;
  nativeBuildInputs = [
    pkgs.bun
    pkgs.nodejs
    pkgs.makeWrapper
    pkgs.pkg-config
  ];
  buildInputs = [ pkgs.fuse3 pkgs.sqlite ];
  # Stripping the Bun executable removes its embedded application.
  dontStrip = true;
  dontConfigure = true;
  buildPhase = ''
    runHook preBuild
    export HOME="$TMPDIR/home"
    export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
    mkdir -p "$HOME"
    cp -R ${nodeModules}/. .
    chmod -R u+w node_modules packages
    patchShebangs node_modules packages/*/node_modules
    bun run check
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    install -Dm755 dist/pi-chat "$out/bin/pi-chat"
    # Preserve distribution bubblewrap (including its setuid policy) ahead of the Nix fallback.
    wrapProgram "$out/bin/pi-chat" \
      --prefix PATH : ${lib.makeBinPath [ pkgs.nix ]} \
      --suffix PATH : /usr/bin:${lib.makeBinPath [ pkgs.bubblewrap ]}
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    cd "$TMPDIR"
    "$out/bin/pi-chat" --help
    "$out/bin/pi-chat" start --help
    runHook postInstallCheck
  '';
  passthru = { inherit nodeModules; };
  meta = {
    description = "Self-hosted Pi chat workspace";
    mainProgram = "pi-chat";
    platforms = lib.platforms.linux;
  };
}
