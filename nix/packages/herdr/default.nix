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
      hash = "sha256-FOWMO4473hR/wqS4P7zgcGMuEMvAkUQc9K47KhzzoK4=";
    };
  });
  replaceRequired = from: to: text:
    pkgs.lib.throwIfNot (pkgs.lib.all (needle: pkgs.lib.hasInfix needle text) from)
      "herdr: nixpkgs' postPatch no longer contains one of ${builtins.toJSON from}"
      (pkgs.lib.replaceStrings from to text);
  browserEnabled = pkgs.stdenv.hostPlatform.system == "x86_64-linux";
  cef = import "${packageSources.herdr-browser}/nix/cef.nix" { inherit pkgs; };
  desktop = (pkgs.herdr-desktop.override { herdr-core = core; }).overrideAttrs (old: {
    version = "0.1.21";
    src = packageSources.herdr-app;
    buildInputs = old.buildInputs ++ [ pkgs.aws-lc ] ++ pkgs.lib.optional browserEnabled pkgs.ffmpeg-headless;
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
      hash = "sha256-+dg2p5AIYvwrnS30ssc0ZmFpK/XM11ReCEaYCk+iQ8k=";
    };
  } // pkgs.lib.optionalAttrs browserEnabled {
    cargoBuildFeatures = (old.cargoBuildFeatures or [ ]) ++ [ "browser" ];
    env = (old.env or { }) // { CEF_PATH = "${cef.sdk}"; };
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.makeWrapper ];
    postFixup = (old.postFixup or "") + ''
      # Point CEF at the staged libcef so it can resolve sibling ICU data.
      stage="$out/libexec/herdr"
      mkdir -p "$stage"
      cp -rL --no-preserve=mode ${cef.runtime}/. "$stage/"
      test ! -e "$stage/chrome-sandbox"
      mv "$out/bin/herdr-app" "$stage/herdr-app"
      patchelf --replace-needed libcef.so "$stage/libcef.so" "$stage/herdr-app"
      makeWrapper "$stage/herdr-app" "$out/bin/herdr-app" \
        --set-default HERDR_BROWSER_RUNTIME "$stage"
    '';
  });
in
{
  herdr-core = core;
  herdr-desktop = desktop;
}
