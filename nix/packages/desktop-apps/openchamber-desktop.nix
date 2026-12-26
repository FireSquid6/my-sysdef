{ lib, callPackage }:
let
  version = "2.0.3";
in
(callPackage ./appimage-package.nix { }) {
  pname = "openchamber-desktop";
  inherit version;
  url = "https://github.com/openchamber/openchamber/releases/download/v${version}/OpenChamber-${version}-linux-x86_64.AppImage";
  hash = "sha256-CjGebfATwexB3PrUhUu5jUSXZmdw3eM6D3zBDF8ZmW0=";
  desktopFile = "openchamber.desktop";
  iconFile = "openchamber.svg";
  iconExtension = "svg";
  description = "OpenChamber Electron desktop interface for OpenCode";
  homepage = "https://github.com/openchamber/openchamber";
  license = lib.licenses.mit;
  extraPkgs = pkgs: [
    pkgs.git
    pkgs.libsecret
    pkgs.libnotify
  ];
}
