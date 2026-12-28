# The same home configuration on both workstations; no OS installation module.
{
  config,
  lib,
  workstationBundle,
  ...
}:
{
  imports = [
    ../profiles/workstation.nix
    ./desktop.nix
  ];
  personal = {
    desktopRuntimeProvided = true;
    legacySessionFiles = false;
    modules.gamedev.enable = true;
  };
  # Use the identical, GPU-wrapped inventory installed by the package-profile
  # deployment. Don't install duplicate unwrapped apps from legacy group lists.
  home.packages = lib.mkForce [
    workstationBundle
    config.programs.home-manager.package
  ];
  # Only the bundle has a lib folder, so the profile's lib is a link into the
  # read-only bundle. Home Manager writes its font cache there; make it a folder.
  home.extraProfileCommands = lib.mkBefore ''
    if [[ -L $out/lib ]]; then
      libraries=$(readlink -f "$out/lib")
      rm "$out/lib"
      mkdir "$out/lib"
      ln -s "$libraries"/* "$out/lib/"
    fi
  '';
  home.sessionPath = lib.mkBefore [ "${config.home.homeDirectory}/.nix-profile/bin" ];
  targets.genericLinux.enable = true;
  systemd.user.services.nanosync = {
    Unit.Description = "Nanosync client daemon";
    Service = {
      ExecStart = "%h/.nix-profile/bin/nanosync client daemon --client-dir %h/.nanosync --non-interactive";
      Restart = "always";
      RestartSec = 5;
      TimeoutStopSec = 120;
      UMask = "0077";
    };
    Install.WantedBy = [ "default.target" ];
  };
  xdg.configFile =
    lib.genAttrs
      (map (name: "systemd/user/${name}.service.d/50-nix-graphics-boundary.conf") [
        "xdg-desktop-portal"
        "xdg-desktop-portal-hyprland"
        "xdg-desktop-portal-gtk"
      ])
      (_: {
        source = "${workstationBundle}/share/nix-desktop/native-graphics.conf";
      })
    // {
      "Kvantum/Kvantum-Tokyo-Night".source =
        "${workstationBundle.applications.kvantum-tokyo-night}/share/Kvantum/Kvantum-Tokyo-Night";
    };
}
