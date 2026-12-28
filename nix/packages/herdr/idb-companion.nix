# Meta's prebuilt, signed iOS Simulator companion for herdr-screen.
{ pkgs }:
pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "idb-companion";
  version = "1.8.0";
  src = pkgs.fetchurl {
    url = "https://github.com/meta/idb/releases/download/v${finalAttrs.version}/idb-companion.macos-arm64.tar.gz";
    hash = "sha256-DGcS7+oVkm4WMWC84ilcAqAd0msuSICJU24vGAKMTDo=";
  };
  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;
  # Stripping or patching would break the code signatures.
  dontFixup = true;
  # The archive has no top folder, and the binary looks for its Resources and
  # bundles beside itself.
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec/idb-companion"
    tar -xzf "$src" -C "$out/libexec/idb-companion"
    test -x "$out/libexec/idb-companion/idb_companion"
    test -d "$out/libexec/idb-companion/Resources"
    runHook postInstall
  '';
  meta = {
    description = "Controls iOS simulators for herdr-screen";
    homepage = "https://github.com/meta/idb";
    license = pkgs.lib.licenses.mit;
    platforms = [ "aarch64-darwin" ];
    sourceProvenance = [ pkgs.lib.sourceTypes.binaryNativeCode ];
  };
})
