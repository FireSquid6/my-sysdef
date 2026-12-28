{ pkgs, source }:
let
  inherit (pkgs) lib;
  src = "${source}/browser";
  nodeModules = pkgs.stdenvNoCC.mkDerivation {
    pname = "herdr-browser-node-modules";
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
  hash = "sha256-YBMLMYn5fqFgQPJZOlGK1iZFmkVtgkTkaYMdsvk4MGw=";
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "herdr-browser";
  version = "0.1.0";
  inherit src;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  dontConfigure = true;
  dontBuild = true;
  installPhase = ''
    runHook preInstall
    root="$out/libexec/herdr-browser"
    mkdir -p "$root" "$out/bin"
    cp -R src package.json skills "$root/"
    ln -s ${nodeModules}/node_modules "$root/node_modules"
    for command in herdr-browser:cli.ts herdr-page:page.ts; do
      makeWrapper ${lib.getExe pkgs.bun} "$out/bin/''${command%%:*}" \
        --add-flags "$root/src/''${command#*:}" \
        --suffix PATH : ${
          lib.makeBinPath [
            pkgs.nodejs
            pkgs.openssh
            pkgs.procps
          ]
        } ${
          # Linux finds Chrome or Chromium on PATH; the Mac has no other copy.
          lib.optionalString pkgs.stdenv.hostPlatform.isDarwin
            "--set-default HERDR_BROWSER_CHROME ${lib.getExe pkgs.google-chrome}"
        }
    done
    makeWrapper "$out/bin/herdr-browser" "$out/bin/herdr-open-url" --add-flags url
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR/home"
    "$out/bin/herdr-browser" new --help | grep -F -- --window
    "$out/bin/herdr-page" commands | grep -F take_snapshot
    runHook postInstallCheck
  '';
  passthru = { inherit nodeModules; };
  meta = {
    description = "Chrome on this computer, with its network and its agents on a Herdr host";
    homepage = "https://github.com/FireSquid6/herdr-forks";
    mainProgram = "herdr-browser";
    platforms = lib.platforms.linux ++ [ "aarch64-darwin" ];
  };
}
