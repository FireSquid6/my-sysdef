{ pkgs, upstream, server }:
let
  inherit (pkgs) lib;
  electrobun = "2.0.8";
  hutch = "0.31.0";
  # Hutch only accepts the exact Bun version that this Electrobun release names.
  bun = pkgs.bun.overrideAttrs (_: rec {
    version = "1.4.4";
    src = fetchAsset "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64-baseline.zip" "sha256-4ERutVmVdy65iUvrrppr42jZhai5Jx7hJEhvmUbu3XY=";
  });
  fetchAsset = url: hash: pkgs.fetchurl { inherit url hash; };
  releaseAsset = name: hash: pkgs.fetchurl {
    url = "https://github.com/blackboardsh/electrobun/releases/download/v${electrobun}/electrobun-${name}-linux-x64.tar.gz";
    inherit hash;
  };
  coreArchive = releaseAsset "core" "sha256-C8L5bJL3AY+2AVkxcwDVmGIIV9jyFGFjaBR8X7AQ8dU=";
  hutchArchive = releaseAsset "hutch" "sha256-wryQum7c7B7NBn6qgvU8kHFCpbLcnY+0V9b/dzXHfp4=";
in
pkgs.stdenv.mkDerivation {
  pname = "pi-chat-desktop";
  inherit (server) version;
  src = upstream.outPath;
  nativeBuildInputs = [ bun ] ++ (with pkgs; [ autoPatchelfHook patchelf zstd wrapGAppsHook3 ]);
  buildInputs = with pkgs; [ webkitgtk_4_1 libsoup_3 glib-networking gtk3 libayatana-appindicator stdenv.cc.cc.lib ];
  dontConfigure = true;
  dontStrip = true;
  buildPhase = ''
    runHook preBuild
    export HOME="$TMPDIR/home" HUTCH_DEFAULT_ELECTROBUN=${electrobun}
    export HUTCH_HOME="$HOME/.hutch" DASH_RELEASE_OFFLINE=1 HUTCH_NO_UPDATE_CHECK=1
    core="$HUTCH_HOME/releases/electrobun/${electrobun}/linux-x64"
    toolchain="$HUTCH_HOME/toolchains/bun/${bun.version}/linux-x64"
    mkdir -p "$core" "$toolchain"
    tar -xf ${coreArchive} -C "$core"
    sha256sum ${coreArchive} | cut -d' ' -f1 > "$core/.core-complete"
    ln -s ${lib.getExe bun} "$toolchain/bun"
    printf '%s\n' '${bun.version}' > "$toolchain/.hutch-toolchain"
    tar -xf ${hutchArchive}
    engine="$PWD/hutch-v${hutch}-linux-x64/bin/hutch-engine"
    for binary in "$engine" "$core/zig-zstd"; do
      patchelf --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} "$binary"
    done
    cp -R ${server.nodeModules}/. .
    (cd packages/desktop && "$engine" electrobun build --env=stable)
    runHook postBuild
  '';
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec" "$out/bin" "$out/share/applications"
    tar --zstd -xf packages/desktop/artifacts/stable-linux-x64-pi-chat.tar.zst -C "$out/libexec"
    substitute "$out/libexec/pi-chat/pi-chat.desktop" "$out/share/applications/app.pi-chat.desktop" \
      --replace-fail 'Name=pi-chat' 'Name=Pi Chat' \
      --replace-fail 'Comment=pi-chat' 'Comment=Connect to a Pi Chat server' \
      --replace-fail 'Exec=launcher' "Exec=$out/bin/pi-chat-desktop" \
      --replace-fail 'Categories=Utility;' $'Icon=internet-chat\nCategories=Network;Chat;'
    runHook postInstall
  '';
  preFixup = ''
    addAutoPatchelfSearchPath "$out/libexec/pi-chat/bin"
  '';
  dontWrapGApps = true;
  postFixup = ''
    makeWrapper "$out/libexec/pi-chat/bin/launcher" "$out/bin/pi-chat-desktop" \
      "''${gappsWrapperArgs[@]}"
  '';
  meta = {
    description = "Desktop client for Pi Chat";
    mainProgram = "pi-chat-desktop";
    platforms = [ "x86_64-linux" ];
  };
}
