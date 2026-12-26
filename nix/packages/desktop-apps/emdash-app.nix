{ lib, callPackage }:
let
  version = "0.4.16";
in
(callPackage ./appimage-package.nix { }) {
  pname = "emdash-app";
  inherit version;
  mainProgram = "emdash";
  url = "https://github.com/generalaction/emdash/releases/download/v${version}/emdash-x86_64.AppImage";
  hash = "sha256-MFuYEkcQ4jQ18GZT8bUjeS27TxB7zbsy0upo/lKLj8k=";
  desktopFile = "emdash.desktop";
  iconFile = "emdash.png";
  description = "Run multiple coding agents in parallel";
  homepage = "https://github.com/generalaction/emdash";
  license = lib.licenses.mit;
  extraPkgs = pkgs: [
    pkgs.git
    pkgs.libsecret
    pkgs.libnotify
  ];
}
