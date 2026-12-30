{
  lib,
  appimageTools,
  fetchurl,
}:
let
  pname = "cap";
  version = "0.7.1";
  src = fetchurl {
    # Official Linux AppImage linked from the cap-v0.7.1 GitHub release.
    url = "https://cdn.crabnebula.app/asset/01M9R0KMF9MWE2RKT0W6CCK4V0";
    hash = "sha256-K5hTI1VXGCKTXqyw4tjzVRifZZgrDj1486APQvmTM4E=";
  };
  contents = appimageTools.extract { inherit pname version src; };
in
appimageTools.wrapType2 {
  inherit pname version src;

  extraInstallCommands = ''
    # Keep the upstream desktop ID for portal and Wayland integration.
    install -Dm644 ${contents}/Cap.desktop "$out/share/applications/Cap.desktop"
    substituteInPlace "$out/share/applications/Cap.desktop" \
      --replace-fail 'Exec=Cap %U' "Exec=$out/bin/cap %U"
    cp -r ${contents}/usr/share/icons "$out/share/"
  '';

  meta = {
    description = "Screen recorder and screenshot editor";
    homepage = "https://github.com/capsoftware/cap";
    license = lib.licenses.agpl3Only;
    mainProgram = "cap";
    platforms = [ "x86_64-linux" ];
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
