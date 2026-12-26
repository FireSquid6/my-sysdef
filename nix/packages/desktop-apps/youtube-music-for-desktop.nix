{ lib, callPackage }:
let
  version = "0.17.13";
in
(callPackage ./appimage-package.nix { }) {
  pname = "youtube-music-for-desktop";
  inherit version;
  url = "https://github.com/Venipa/ytmdesktop2/releases/download/v${version}/YouTube-Music-for-Desktop-${version}.AppImage";
  hash = "sha256-VsMLHe6BbiJ7Yneko4DbYRnZZV6Pvw99tg05p/KB/p0=";
  desktopFile = "youtube music for desktop.desktop";
  iconFile = "youtube music for desktop.png";
  description = "Venipa's YouTube Music desktop client with Last.fm support";
  homepage = "https://github.com/Venipa/ytmdesktop2";
  license = lib.licenses.cc0;
}
