{
  pkgs,
  resolverOrigin,
  helperBun,
  helperBunOrigin,
}:
let
  clients = import ./agent-safe/clients.nix { inherit pkgs; };
  integration = import ./agent-safe/integration.nix { inherit pkgs helperBun; };
  scopedGithub = import ./agent-safe/scoped-gh.nix { inherit pkgs helperBun; };
  nodeModules = import ./agent-safe/dependencies.nix { inherit pkgs; };
  authfs = import ./agent-safe/authfs.nix { inherit pkgs; };
  opencodeAuth =
    if pkgs.stdenv.hostPlatform.system == "x86_64-linux" then
      import ./agent-safe/opencode-auth.nix {
        inherit pkgs;
        bun = helperBun;
      }
    else
      null;
  bunConfig = pkgs.writeText "agent-safe-bunfig.toml" "";
  hostTsconfig = pkgs.writeText "agent-safe-host-tsconfig.json" "{}";
  helperClosure = pkgs.closureInfo {
    rootPaths = [
      integration
      integration.helpers
      helperBun
    ];
  };
  helperBase = pkgs.writeText "agent-safe-helper-base.json" (
    builtins.toJSON {
      binary = "${integration}/bin/agent-safe-guest";
      root = toString integration;
      binRoot = toString integration.helpers;
      bun = "${helperBun}/bin/bun";
      bunfig = toString bunConfig;
      bunOrigin = helperBunOrigin;
    }
  );
  helperMetadata = pkgs.runCommand "agent-safe-helper-metadata" { } ''
    mkdir -p "$out"
    ${pkgs.python3}/bin/python3 - ${helperBase} ${helperClosure}/store-paths "$out/helper.json" "$out" <<'PY'
    import json, pathlib, sys
    metadata = json.loads(pathlib.Path(sys.argv[1]).read_text())
    metadata["storePaths"] = sorted(set(pathlib.Path(sys.argv[2]).read_text().splitlines()) | {sys.argv[4]})
    pathlib.Path(sys.argv[3]).write_text(json.dumps(metadata, sort_keys=True))
    PY
  '';
  runtimeOptions = {
    resolverBinary = "${resolver}/bin/agent-safe-resolve";
    hostToolsPath = toString hostTools;
    helperRoot = toString helperMetadata;
  };
  runtimeOptionsFile = pkgs.writeText "agent-safe-runtime-options.json" (
    builtins.toJSON runtimeOptions
  );
  packagedOptions = pkgs.writeText "agent-safe-packaged.ts" ''
    export const packaged = ${builtins.toJSON runtimeOptions};
  '';
  hostPython = pkgs.python3.withPackages (packages: [ packages.tomlkit ]);
  hostTools = pkgs.writeText "agent-safe-host-tools.json" (
    builtins.toJSON (
      {
        python = "${hostPython}/bin/python3";
        authfs = "${authfs}/bin/agent-safe-authfs";
        authfsOrigin = {
          nixpkgs = resolverOrigin;
          source = "sysdef:scripts/agent-safe/authfs";
          daemonSha256 = builtins.hashFile "sha256" ../../scripts/agent-safe/authfs/daemon.py;
          storeSha256 = builtins.hashFile "sha256" ../../scripts/agent-safe/authfs/store.py;
        };
        openssl = "${pkgs.openssl}/bin/openssl";
        bun = "${helperBun}/bin/bun";
        inherit helperBunOrigin resolverOrigin;
        system = pkgs.stdenv.hostPlatform.system;
        clients = builtins.mapAttrs (name: package: {
          version = package.version;
          binary = "${package}/bin/${name}";
          root = toString package;
          origin = package.origin;
        }) clients;
        nix = "${pkgs.nix}/bin/nix";
        nixStore = "${pkgs.nix}/bin/nix-store";
        bwrap = "/usr/bin/bwrap";
        nativeBwrap = {
          required = true;
          version = "bubblewrap 0.11.1";
          sha256 = "523da3e7399044be5163aee6f57a77a6bef7454376e28f0a0627920bae1b76b6";
          uid = 0;
          mode = "0755";
          platform = "x86_64-linux";
          reason = "Distribution AppArmor executable profile is required for unprivileged user/network namespaces; no Nix-path fallback";
        };
        systemdRun = "${pkgs.systemd}/bin/systemd-run";
        systemctl = "${pkgs.systemd}/bin/systemctl";
        gh = "${pkgs.gh}/bin/gh";
        git = "${pkgs.git}/bin/git";
        versions = {
          gh = pkgs.gh.version;
          git = pkgs.git.version;
        };
      }
      // pkgs.lib.optionalAttrs (opencodeAuth != null) {
        opencodeAuthWorker = "${opencodeAuth}/bin/agent-safe-opencode-auth-worker";
        opencodeAuthRuntime = "${opencodeAuth}/share/agent-safe-opencode-auth/runtime.json";
        opencodeAuthOrigin =
          (builtins.fromJSON (builtins.readFile ./agent-safe/opencode-auth/source.json))
          // {
            workerSha256 = builtins.hashFile "sha256" ../../scripts/agent-safe/opencode-auth/worker.ts;
            entrySha256 = builtins.hashFile "sha256" ../../scripts/agent-safe/opencode-auth/entry.ts;
          };
      }
    )
  );
  resolverConfig = pkgs.writeText "agent-safe-resolver-config.json" (
    builtins.toJSON {
      nixpkgsPath = toString pkgs.path;
      system = pkgs.stdenv.hostPlatform.system;
      runtimeExpression = "${./agent-safe}/runtime.nix";
      nix = "${pkgs.nix}/bin/nix";
      nixStore = "${pkgs.nix}/bin/nix-store";
      origin = resolverOrigin;
      scopedGithub = toString scopedGithub;
      integration = {
        root = toString integration;
        helperRoot = toString integration.helpers;
        helperBinary = "${integration}/bin/agent-safe-guest";
        helperBun = "${helperBun}/bin/bun";
        inherit helperBunOrigin;
      };
    }
  );
  resolver = pkgs.writeShellApplication {
    name = "agent-safe-resolve";
    text = ''
      export AGENT_SAFE_RESOLVER_CONFIG=${resolverConfig}
      exec ${pkgs.python3}/bin/python3 ${./agent-safe/resolve.py} "$@"
    '';
  };
  launcher = pkgs.writeShellApplication {
    name = "agent-safe";
    runtimeInputs = [
      helperBun
      pkgs.nix
      pkgs.systemd
      hostPython
    ];
    text = ''
      unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
      exec ${helperBun}/bin/bun --no-install --no-env-file --no-macros --config=${bunConfig} --tsconfig-override=${hostTsconfig} @out@/lib/agent-safe/entry.ts "$@"
    '';
    meta = {
      description = "Fail-closed agent-safe policy inspector (launcher implementation in progress)";
      platforms = pkgs.lib.platforms.linux;
      mainProgram = "agent-safe";
    };
  };
  packaged = launcher.overrideAttrs (previous: {
    buildCommand = previous.buildCommand + ''
      mkdir -p "$out/lib"
      cp -r ${../../scripts/agent-safe} "$out/lib/agent-safe"
      chmod -R u+w "$out/lib/agent-safe"
      install -m644 ${./agent-safe/entry.ts} "$out/lib/agent-safe/entry.ts"
      install -m644 ${packagedOptions} "$out/lib/agent-safe/packaged.ts"
      ln -s ${nodeModules} "$out/lib/node_modules"
      substituteInPlace "$out/bin/agent-safe" --replace-fail '@out@' "$out"
      install -Dm644 ${../../docs/examples/agent-safe/config.toml} "$out/share/agent-safe/config.toml.example"
      install -Dm644 ${hostTools} "$out/share/agent-safe/host-tools.json"
      install -Dm644 ${runtimeOptionsFile} "$out/share/agent-safe/runtime-options.json"
      ln -s ${resolver}/bin/agent-safe-resolve "$out/bin/agent-safe-resolve"
    '';
    passthru = (previous.passthru or { }) // {
      inherit
        clients
        resolver
        hostTools
        integration
        scopedGithub
        nodeModules
        helperBun
        helperMetadata
        authfs
        opencodeAuth
        ;
      tests.packages =
        pkgs.runCommand "agent-safe-package-tests"
          {
            nativeBuildInputs = [
              helperBun
              pkgs.python3
            ];
          }
          ''
            mkdir -p nix/packages/agent-safe test
            cp ${./agent-safe/resolve.py} nix/packages/agent-safe/resolve.py
            cp ${../../test/agent-safe-packages.test.ts} test/agent-safe-packages.test.ts
            bun test --timeout 0 test/agent-safe-packages.test.ts
            touch "$out"
          '';
      tests.policy =
        pkgs.runCommand "agent-safe-policy-tests"
          {
            nativeBuildInputs = [ helperBun ];
            APPROVALS_PYTHON = "${hostPython}/bin/python3";
          }
          ''
            mkdir -p scripts test docs/examples/agent-safe
            cp ${../../docs/examples/agent-safe/config.toml} docs/examples/agent-safe/config.toml
            cp -r ${../../scripts/agent-safe} scripts/agent-safe
            cp ${../../test/agent-safe.test.ts} test/agent-safe.test.ts
            cp ${../../test/agent-safe-cli.test.ts} test/agent-safe-cli.test.ts
            bun test --timeout 0 test/agent-safe.test.ts test/agent-safe-cli.test.ts
            ${packaged}/bin/agent-safe --help > help.txt
            grep -q 'agent-safe doctor' help.txt
            touch "$out"
          '';
    };
  });
in
packaged
