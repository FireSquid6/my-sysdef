{ pkgs, packageSources }:
let
  hermes = import ./hermes {
    inherit pkgs;
    upstream = packageSources.hermes;
  };
in
(import ./global-tools {
  inherit pkgs;
  # Reuse the Python build tooling already pinned by Hermes' upstream lockfile.
  inherit (hermes.upstream) inputs;
})
// pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isx86_64 (
  (import ./desktop-apps { inherit pkgs; })
  // {
    sandbox = import ./herdr/sandbox.nix {
      inherit pkgs;
      source = packageSources.herdr-browser;
    };
    hex = packageSources.hex.packages.${pkgs.stdenv.hostPlatform.system}.hex;
    nanosync = packageSources.nanosync.packages.${pkgs.stdenv.hostPlatform.system}.nanosync-desktop;
    pi-chat-desktop = import ./pi-chat-desktop.nix {
      inherit pkgs;
      upstream = packageSources.pi-chat;
      server = packageSources.pi-chat.packages.${pkgs.stdenv.hostPlatform.system}.pi-chat;
    };
  }
)
// (import ./herdr { inherit pkgs packageSources; })
// {
  inherit hermes;
  pi = packageSources.pi.packages.${pkgs.stdenv.hostPlatform.system}.pi;
  pi-chat = packageSources.pi-chat.packages.${pkgs.stdenv.hostPlatform.system}.pi-chat;
  adm = packageSources.adm.packages.${pkgs.stdenv.hostPlatform.system}.adm;
  blood = pkgs.callPackage ./blood.nix { };
  glances-cli = pkgs.callPackage ./glances-cli.nix { };
  s-nail = pkgs.callPackage ./s-nail.nix { };
  kvantum-tokyo-night = pkgs.callPackage ./kvantum-tokyo-night.nix { };
}
