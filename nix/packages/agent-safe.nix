{ pkgs, resolverOrigin }:
let
  clients = import ./agent-safe/clients.nix { inherit pkgs; };
  hostPython = pkgs.python3.withPackages (packages: [ packages.tomlkit ]);
  hostTools = pkgs.writeText "agent-safe-host-tools.json" (
    builtins.toJSON {
      python = "${hostPython}/bin/python3";
      openssl = "${pkgs.openssl}/bin/openssl";
      bun = "${pkgs.bun}/bin/bun";
      nix = "${pkgs.nix}/bin/nix";
      nixStore = "${pkgs.nix}/bin/nix-store";
      bwrap = "${pkgs.bubblewrap}/bin/bwrap";
      systemdRun = "${pkgs.systemd}/bin/systemd-run";
      systemctl = "${pkgs.systemd}/bin/systemctl";
      gh = "${pkgs.gh}/bin/gh";
      git = "${pkgs.git}/bin/git";
      versions = {
        gh = pkgs.gh.version;
        git = pkgs.git.version;
      };
    }
  );
  resolverConfig = pkgs.writeText "agent-safe-resolver-config.json" (
    builtins.toJSON {
      nixpkgsPath = toString pkgs.path;
      system = pkgs.stdenv.hostPlatform.system;
      runtimeExpression = "${./agent-safe}/runtime.nix";
      nix = "${pkgs.nix}/bin/nix";
      nixStore = "${pkgs.nix}/bin/nix-store";
      origin = resolverOrigin;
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
      pkgs.bun
      pkgs.nix
      pkgs.bubblewrap
      pkgs.systemd
      hostPython
    ];
    text = ''exec bun ${../../scripts/agent-safe}/cli.ts "$@"'';
    meta = {
      description = "Fail-closed agent-safe policy inspector (launcher implementation in progress)";
      platforms = pkgs.lib.platforms.linux;
      mainProgram = "agent-safe";
    };
  };
in
launcher.overrideAttrs (previous: {
  buildCommand = previous.buildCommand + ''
    install -Dm644 ${../../docs/examples/agent-safe/config.toml} "$out/share/agent-safe/config.toml.example"
    install -Dm644 ${hostTools} "$out/share/agent-safe/host-tools.json"
    ln -s ${resolver}/bin/agent-safe-resolve "$out/bin/agent-safe-resolve"
  '';
  passthru = (previous.passthru or { }) // {
    inherit clients resolver hostTools;
    tests.packages =
      pkgs.runCommand "agent-safe-package-tests"
        {
          nativeBuildInputs = [
            pkgs.bun
            pkgs.python3
          ];
        }
        ''
          mkdir -p nix/packages/agent-safe test
          cp ${./agent-safe/resolve.py} nix/packages/agent-safe/resolve.py
          cp ${../../test/agent-safe-packages.test.ts} test/agent-safe-packages.test.ts
          bun test test/agent-safe-packages.test.ts
          touch "$out"
        '';
    tests.policy = pkgs.runCommand "agent-safe-policy-tests" { nativeBuildInputs = [ pkgs.bun ]; } ''
      mkdir -p scripts test docs/examples/agent-safe
      cp ${../../docs/examples/agent-safe/config.toml} docs/examples/agent-safe/config.toml
      cp -r ${../../scripts/agent-safe} scripts/agent-safe
      cp ${../../test/agent-safe.test.ts} test/agent-safe.test.ts
      bun test test/agent-safe.test.ts
      ${launcher}/bin/agent-safe --help > help.txt
      grep -q 'does not launch clients' help.txt
      touch "$out"
    '';
  };
})
