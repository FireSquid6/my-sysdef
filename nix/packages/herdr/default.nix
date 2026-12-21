{ pkgs, packageSources }:
let
  # Reuse nixpkgs' native dependencies, desktop integration and sandbox patches.
  # Source and dependency hashes are pinned independently of nixpkgs releases.
  core = pkgs.herdr-core.overrideAttrs (old: {
    version = "0.1.23";
    src = packageSources.herdr-core;
    # Keep the default branch's relogin readiness fix until this branch picks it up.
    patches = (old.patches or [ ]) ++ [ ./core-relogin-test.patch ];
    buildInputs = (old.buildInputs or [ ]) ++ [ pkgs.aws-lc ];
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.pkg-config ];
    nativeCheckInputs = old.nativeCheckInputs ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.util-linux;
    postPatch = pkgs.lib.replaceStrings
      [
        "src/runtime/tests.rs,src/viewers/tests.rs,"
        ",tests/macos_distribution.rs"
        "'run(&s, &[&agent])' 'run(&s, &[\"bash\", &agent])'"
      ]
      [
        ""
        ""
        "'#!/bin/bash' '#!${pkgs.bash}/bin/bash'"
      ]
      old.postPatch
      + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
        # Fake SSH needs an interactive shell even when the build user has none.
        substituteInPlace crates/herdr-core/tests/common/mod.rs \
          --replace-fail 'env -i HOME={r} PATH=' 'env -i HOME={r} SHELL=${pkgs.bash}/bin/bash PATH='
        substituteInPlace crates/herdr-core/tests/resume.rs \
          --replace-fail 'Path::new("/bin/bash")' 'Path::new("${pkgs.bash}/bin/bash")'
        substituteInPlace crates/herdr-core/tests/login_environment.rs \
          --replace-fail '/bin/bash' '${pkgs.bash}/bin/bash' \
          --replace-fail 'sleep 60' '${pkgs.coreutils}/bin/sleep 60' \
          --replace-fail 'sleep 30' '${pkgs.coreutils}/bin/sleep 30' \
          --replace-fail 'head -c' '${pkgs.coreutils}/bin/head -c' \
          --replace-fail 'touch ' '${pkgs.coreutils}/bin/touch '
        substituteInPlace crates/herdr-core/tests/distribution.rs \
          --replace-fail '/usr/bin/sh' '${pkgs.runtimeShell}' \
          --replace-fail '.program("unshare")' '.program("${pkgs.util-linux}/bin/unshare")' \
          --replace-fail 'set -e; mount --make-rprivate' 'set -e; PATH=${pkgs.util-linux}/bin:$PATH; mount --make-rprivate'
      '';
    preCheck = old.preCheck + ''
      export HC_TEST_TMPDIR="$TMPDIR"
    '';
    # Like nixpkgs' two existing exclusions, this new remote-bootstrap test
    # expects to copy this ELF to another machine. Nix deliberately disables
    # that path because the remote may not have its /nix/store dependencies.
    checkFlags = (old.checkFlags or [ ]) ++ [
      "--skip=interactive_add_uses_the_same_ssh_target_for_login_and_install"
    ];
    cargoDeps = pkgs.rustPlatform.fetchCargoVendor {
      pname = "herdr-core";
      version = "0.1.23";
      src = packageSources.herdr-core;
      hash = "sha256-FOWMO4473hR/wqS4P7zgcGMuEMvAkUQc9K47KhzzoK4=";
    };
  });
  browserEnabled = pkgs.stdenv.hostPlatform.system == "x86_64-linux";
  cef = import "${packageSources.herdr-browser}/nix/cef.nix" { inherit pkgs; };
  desktop = (pkgs.herdr-desktop.override { herdr-core = core; }).overrideAttrs (old: {
    version = "0.1.21";
    src = packageSources.herdr-app;
    # Keep the default branch's sandbox xattr test fix until this branch picks it up.
    patches = (old.patches or [ ]) ++ [ ./app-wsl-test.patch ];
    buildInputs = old.buildInputs ++ [ pkgs.aws-lc ] ++ pkgs.lib.optional browserEnabled pkgs.ffmpeg-headless;
    nativeCheckInputs = old.nativeCheckInputs ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.util-linux;
    postPatch = pkgs.lib.replaceStrings
      [
        "defaults/frame/settings/main.js"
        "A build from source: it updates with git, not here."
        "mod_files.rs,mods.rs,"
        "mods/render_tests.rs,"
      ]
      [
        "defaults/frame/settings/pages/updates.js"
        "This build updates with git."
        "main.rs,"
        "programs.rs,"
      ]
      old.postPatch
      + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
        substituteInPlace src/core_bin.rs \
          --replace-fail 'Command::new("/bin/sh").args(["-c", "test -w' \
            'Command::new("${pkgs.runtimeShell}").args(["-c", "test -w'
        substituteInPlace src/mods.rs \
          --replace-fail '/bin/bash' '${pkgs.bash}/bin/bash'
      '';
    preCheck = old.preCheck
      + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
        substituteInPlace src/wsl/find-core.sh \
          --replace-fail 'command -p od ' '${pkgs.coreutils}/bin/od '
      ''
      + pkgs.lib.optionalString browserEnabled ''
        export LD_LIBRARY_PATH=${cef.runtime}:"$LD_LIBRARY_PATH"
      '';
    cargoDeps = pkgs.rustPlatform.fetchCargoVendor {
      pname = "herdr-desktop";
      version = "0.1.21";
      src = packageSources.herdr-app;
      hash = "sha256-+dg2p5AIYvwrnS30ssc0ZmFpK/XM11ReCEaYCk+iQ8k=";
    };
  } // pkgs.lib.optionalAttrs browserEnabled {
    cargoBuildFeatures = (old.cargoBuildFeatures or [ ]) ++ [ "browser" ];
    cargoCheckFeatures = (old.cargoCheckFeatures or [ ]) ++ [ "browser" ];
    env = (old.env or { }) // { CEF_PATH = "${cef.sdk}"; };
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.makeWrapper ];
    postFixup = old.postFixup + ''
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
