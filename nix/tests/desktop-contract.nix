# Evaluation-time contract for the SHARED standalone desktop, not an OS image.
{
  pkgs,
  homes,
  bundles,
  hosts,
  packageSources,
  outputs,
}:
let
  inherit (pkgs) lib;
  desktop = bundles."firesquid@desktop";
  laptop = bundles."firesquid@deisslaptop";
  required = [
    "hyprland"
    "ags"
    "gjs"
    "bun"
    "pi"
    "claude-code"
    "opencode"
    "chromium"
    "firefox"
    "cap"
    "thunderbird"
    "godot"
    "playerctl"
    "wl-clipboard"
  ];
  homeContract =
    name: home:
    let
      bundle = bundles.${name};
      inherit (home.personal) paths managedLinks;
    in
    builtins.elem bundle home.home.packages
    && home.personal.desktopRuntimeProvided
    && !home.personal.legacySessionFiles
    && home.targets.genericLinux.enable
    && !home.targets.genericLinux.gpu.enable
    && !(home.services.hypridle.enable or false)
    && home.personal.managedLinks.".config/hypr" == "dotfiles/hypr"
    && home.personal.managedLinks.".config/ags" == "ags"
    && home.personal.managedLinks."${home.personal.paths.pi}/AGENTS.md" == "pi/AGENTS.md"
    && home.personal.managedLinks."${home.personal.paths.pi}/models.json" == "pi/models.json"
    && home.personal.managedLinks."${home.personal.paths.pi}/skills/ags" == "pi/skills/ags"
    && !(builtins.hasAttr "${paths.pi}/skills" managedLinks)
    && managedLinks."${paths.claude}/rules/engineering.md" == "pi/AGENTS.md"
    && managedLinks."${paths.claude}/skills" == "claude/skills"
    && managedLinks."${paths.claude}/sandbox-status.sh" == "claude/sandbox-status.sh"
    && managedLinks."${paths.opencode}/plugins/sandbox-status" == "opencode/plugins/sandbox-status"
    && managedLinks."${paths.opencode}/AGENTS.md" == "pi/AGENTS.md"
    &&
      managedLinks."${paths.opencode}/themes/tokyonight-transparent.json"
      == "opencode/themes/tokyonight-transparent.json"
    && !(builtins.hasAttr "${paths.opencode}/skills/herdr-orchestration" managedLinks)
    && lib.all (skill: managedLinks."${paths.opencode}/skills/${skill}" == "pi/skills/${skill}") [
      "tdd"
      "code-review"
      "grilling"
      "to-spec"
    ]
    && home.personal.managedLinks."${home.personal.paths.hermes}/SOUL.md" == "hermes/SOUL.md"
    &&
      lib.all
        (path: !(builtins.hasAttr "${home.personal.paths.hermes}/${path}" home.personal.managedLinks))
        [
          ".env"
          "auth.json"
          "state.db"
          "skills"
        ];
in
assert !(outputs ? nixosConfigurations);
assert !(outputs ? nixosModules);
assert lib.assertMsg (
  desktop.managedPackages == laptop.managedPackages
) "Workstations must share one inventory; place hardware differences in host settings.";
assert lib.all (name: builtins.elem name desktop.managedPackages) required;
# Graphics must come from each host's explicit settings, not build-time probing.
assert lib.all (
  name:
  bundles.${name}.graphicsConfigured == (hosts.${name}.graphics != null)
  &&
    bundles.${name}.graphicsBackend
    == (if hosts.${name}.graphics == null then "unconfigured" else hosts.${name}.graphics.backend)
) (builtins.attrNames homes);
assert lib.all (name: homeContract name homes.${name}) (builtins.attrNames homes);
assert desktop.applications.hermes.upstream.outPath == packageSources.hermes.outPath;
assert desktop.applications.herdr-core.src.outPath == packageSources.herdr-core.outPath;
assert desktop.applications.herdr-desktop.src.outPath == packageSources.herdr-app.outPath;
assert lib.all (
  home:
  lib.all
    (
      name:
      lib.any (
        package: (package.pname or "") == name || package == desktop || package == laptop
      ) home.home.packages
    )
    [
      "herdr-browser"
      "herdr-screen"
    ]
) (builtins.attrValues homes);
pkgs.runCommand "shared-desktop-contract" { } ''
  # The checkout links these mods to the profile, so they come with their programs.
  for name in browser screen; do
    link=$(readlink ${../../herdr/mods}/$name-pane)
    test "$link" = "../../../.nix-profile/share/herdr/mods/$name-pane"
    for bundle in ${desktop} ${laptop}; do
      diff -r ${packageSources.herdr-browser}/$name/mods/$name-pane "$bundle/share/herdr/mods/$name-pane"
    done
  done
  touch "$out"
''
