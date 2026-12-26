{ pkgs, packageSources }:
let
  # Reuse nixpkgs' native dependencies, desktop integration and sandbox patches.
  # Source and dependency hashes are pinned independently of nixpkgs releases.
  core = pkgs.herdr-core.overrideAttrs (old: {
    version = "0.1.23";
    src = packageSources.herdr-core;
    buildInputs = (old.buildInputs or [ ]) ++ [ pkgs.aws-lc ];
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.pkg-config ];
    cargoDeps = pkgs.rustPlatform.fetchCargoVendor {
      pname = "herdr-core";
      version = "0.1.23";
      src = packageSources.herdr-core;
      hash = "sha256-IrdZR7+6JldW8pb8sM57vXhGawtdLf9v5aKZ3ZQn488=";
    };
  });
  replaceRequired = from: to: text:
    pkgs.lib.throwIfNot (pkgs.lib.all (needle: pkgs.lib.hasInfix needle text) from)
      "herdr: nixpkgs' postPatch no longer contains one of ${builtins.toJSON from}"
      (pkgs.lib.replaceStrings from to text);
  desktop = (pkgs.herdr-desktop.override { herdr-core = core; }).overrideAttrs (old: {
    version = "0.1.21";
    src = packageSources.herdr-app;
    buildInputs = old.buildInputs ++ [ pkgs.aws-lc ];
    postPatch = replaceRequired
      [ "defaults/frame/settings/main.js" ]
      [ "defaults/frame/settings/pages/updates.js" ]
      old.postPatch
      + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
        substituteInPlace src/core_bin.rs \
          --replace-fail 'Command::new("/bin/sh").args(["-c", "test -w' \
            'Command::new("${pkgs.runtimeShell}").args(["-c", "test -w'
      '';
    cargoDeps = pkgs.rustPlatform.fetchCargoVendor {
      pname = "herdr-desktop";
      version = "0.1.21";
      src = packageSources.herdr-app;
      hash = "sha256-o2g+WruMbguDPBnQ27IMEOC1Pc44S6B9Y38xUMiPZeI=";
    };
  });
in
{
  herdr-core = core;
  herdr-desktop = desktop;
  herdr-browser = import ./browser.nix {
    inherit pkgs;
    source = packageSources.herdr-browser;
  };
}
