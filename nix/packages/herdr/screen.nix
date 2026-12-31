{ pkgs, source }:
let
  inherit (pkgs) lib;
  src = "${source}/screen";
  idbCompanion = import ./idb-companion.nix { inherit pkgs; };
  nodeModules = pkgs.stdenvNoCC.mkDerivation {
    pname = "herdr-screen-node-modules";
    version = "0.1.0";
    inherit src;
    nativeBuildInputs = [ pkgs.bun ];
    dontConfigure = true;
    dontFixup = true;
    buildPhase = ''
      runHook preBuild
      export HOME="$TMPDIR/home" BUN_INSTALL_CACHE_DIR="$TMPDIR/cache"
      bun install --frozen-lockfile --production --ignore-scripts --no-progress
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -R node_modules "$out/node_modules"
      runHook postInstall
    '';
    outputHashMode = "recursive";
    outputHash = hash;
  };
  hash = "sha256-RN2i718r11XAoSQKPJWYY5FCszsH/5cpU0+eSvwCeBM=";
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "herdr-screen";
  version = "0.1.0";
  inherit src;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  dontConfigure = true;
  dontBuild = true;
  # The wrapper names its own Bun: Bun.Image is missing from the older one that
  # some profiles have on PATH.
  installPhase = ''
    runHook preInstall
    root="$out/libexec/herdr-screen"
    mkdir -p "$root" "$out/bin"
    cp -R src package.json "$root/"
    mkdir -p "$out/share/herdr/mods"
    cp -R mods/screen-pane "$out/share/herdr/mods/"
    ln -s ${nodeModules}/node_modules "$root/node_modules"
    makeWrapper ${lib.getExe pkgs.bun} "$out/bin/herdr-screen" \
      --add-flags "$root/src/cli.ts" \
      --suffix PATH : ${lib.makeBinPath [ pkgs.openssh ]} ${
        # SSH sessions on the Mac have only the system folders on PATH.
        lib.optionalString pkgs.stdenv.hostPlatform.isDarwin
          "--set-default HERDR_SCREEN_IDB_COMPANION ${idbCompanion}/libexec/idb-companion/idb_companion"
      }
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR/home"
    ${lib.getExe pkgs.bun} -e 'if (typeof Bun.Image !== "function") process.exit(1)'
    "$out/bin/herdr-screen" --help | grep -F 'Usage: herdr-screen'
    runHook postInstallCheck
  '';
  passthru = {
    inherit nodeModules;
  }
  // lib.optionalAttrs pkgs.stdenv.hostPlatform.isDarwin { inherit idbCompanion; };
  meta = {
    description = "Agent desktops and phone emulators in Herdr panes, from this computer or another";
    homepage = "https://github.com/FireSquid6/herdr-forks";
    mainProgram = "herdr-screen";
    platforms = [
      "x86_64-linux"
      "aarch64-darwin"
    ];
  };
}
