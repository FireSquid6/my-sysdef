{
  lib,
  stdenvNoCC,
  fetchurl,
  glibc,
}:
let
  version = "0.0.23";
  archives = {
    x86_64-linux = {
      host = "linux-x86_64";
      hash = "sha256:22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a";
    };
    aarch64-linux = {
      host = "linux-arm64";
      hash = "sha256:d91624e00ac7560d213b17b6e0e44bd147710971a15a4fbd6985bf6efb506d7e";
    };
    aarch64-darwin = {
      host = "macos-arm64";
      hash = "sha256:f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355";
    };
  };
  inherit (stdenvNoCC.hostPlatform) system;
  archive = archives.${system} or (throw "blood: no prebuilt ${version} toolchain for ${system}");
in
stdenvNoCC.mkDerivation {
  pname = "blood";
  inherit version;
  src = fetchurl {
    url = "https://github.com/anomalyco/blood/releases/download/v${version}/blood-${version}-${archive.host}.tar.gz";
    inherit (archive) hash;
  };
  sourceRoot = ".";
  dontFixup = true;
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec/blood" "$out/bin" "$out/share"
    cp -r blood blood-dev std-store "$out/libexec/blood/"
    cp -r share/skill "$out/share/skill"
    cp -r share/migrations "$out/share/migrations"
    ln -s ../libexec/blood/blood ../libexec/blood/blood-dev "$out/bin/"
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME"
    for exe in blood blood-dev; do
      cmp "$exe" "$out/libexec/blood/$exe" ||
        { echo "$exe was modified; std-store is sealed to the release binary" >&2; exit 1; }
    done
    ${lib.optionalString stdenvNoCC.hostPlatform.isLinux "${glibc}/lib/ld-linux*.so.?"} "$out/bin/blood" --version |
      grep -F 'blood ${version}'
    test -s "$out/share/skill/SKILL.md"
    runHook postInstallCheck
  '';
  meta = {
    description = "Blood systems programming language toolchain";
    homepage = "https://github.com/anomalyco/blood";
    license = lib.licenses.mit;
    mainProgram = "blood";
    platforms = lib.attrNames archives;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
  };
}
