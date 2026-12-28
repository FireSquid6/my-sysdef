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
      hash = "sha256-436DZAhMyiZ6SVtEZAmQ7tA7EAPIPMR4IydQrI3pWds=";
    };
  });
in
{
  herdr-core = core;
  herdr-desktop = desktop;
  herdr-cef = let
    cef = import "${packageSources.herdr-browser}/nix/cef.nix" { inherit pkgs; };
  in pkgs.rustPlatform.buildRustPackage {
    pname = "herdr-cef";
    version = "0.1.0";
    inherit (desktop) src cargoDeps;
    cargoBuildFlags = [ "-p" "herdr-cef" ];
    cargoTestFlags = [ "-p" "herdr-cef" ];
    nativeBuildInputs = [ pkgs.cmake pkgs.pkg-config ];
    buildInputs = [ pkgs.aws-lc ];
    dontUseCmakeConfigure = true;
    CEF_PATH = cef.sdk;
    HERDR_CEF_RUNTIME = cef.runtime;
    doInstallCheck = true;
    installCheckPhase = ''
      "$out/bin/herdr-cef" --notices > /dev/null
    '';
  };
  herdr-browser = import ./browser.nix {
    inherit pkgs;
    source = packageSources.herdr-browser;
  };
  herdr-screen = import ./screen.nix {
    inherit pkgs;
    source = packageSources.herdr-browser;
  };
}
