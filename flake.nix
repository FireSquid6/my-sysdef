{
  description = "Shared Linux and macOS user configuration with standalone Nix and Home Manager";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.11";
    hermes.url = "github:NousResearch/hermes-agent";
    pi.url = "github:earendil-works/pi/v1.12.0";
    pi-chat.url = "git+https://github.com/FireSquid6/pi-chat?ref=main";
    adm.url = "git+https://github.com/FireSquid6/agent-workspace-interface?ref=main&rev=321cddf16c946e6b8935e3992f65c276893aff66";
    hex = {
      url = "github:anomalyco/hex/26e54a836bad1398b825bccd436b67eb573004b5"; # v3.9.1
      inputs.nixpkgs.follows = "nixpkgs-desktop";
      inputs.home-manager.follows = "home-manager-desktop";
    };
    nanosync = {
      # Advance this fleet-wide pin in a coordinated rollout, not on one host.
      url = "github:firesquid6/nanosync/2ec8b0f3de7d5d7dc061b7b3e3d0e6e311aa7a7e";
      inputs.nixpkgs.follows = "nixpkgs-desktop";
    };
    herdr-app = {
      url = "git+https://github.com/firesquid6/herdr-app?ref=master&rev=af41775bb8af788fd822dbb0c64c89a4fd4d50f5&submodules=1";
      flake = false;
    };
    herdr-browser = {
      url = "git+https://github.com/FireSquid6/herdr-forks?ref=main&rev=ad586cf987e9df7f0e3ffc384ca09be9ce6651f6";
      flake = false;
    };
    herdr-core = {
      url = "git+https://github.com/firesquid6/herdr-core?ref=master&rev=fae26f209609bd3207b9eae587444d8d175f91eb&submodules=1";
      flake = false;
    };
    nixgl = {
      url = "github:nix-community/nixGL/4306ae1d15adf3d386f1462b330d4f2648404711";
      flake = false;
    };
    # Shared desktop runtime needs Hyprland's Lua API and AGS 3. Headless
    # profiles retain their stable package/module pins.
    nixpkgs-desktop.url = "github:NixOS/nixpkgs/nixos-unstable";
    home-manager-desktop = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs-desktop";
    };
    ags = {
      url = "github:Aylur/ags";
      inputs.nixpkgs.follows = "nixpkgs-desktop";
      inputs.astal.inputs.nixpkgs.follows = "nixpkgs-desktop";
    };
    home-manager = {
      url = "github:nix-community/home-manager/release-25.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-desktop,
      home-manager-desktop,
      ags,
      home-manager,
      hermes,
      pi,
      pi-chat,
      adm,
      hex,
      nanosync,
      herdr-app,
      herdr-browser,
      herdr-core,
      nixgl,
    }:
    let
      inherit (nixpkgs) lib;
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = lib.genAttrs systems;
      hosts = import ./nix/hosts.nix;
      workstations = lib.filterAttrs (_: spec: spec.workstation or false) hosts;
      packageSources = {
        inherit
          hermes
          pi
          pi-chat
          adm
          hex
          nanosync
          herdr-app
          herdr-browser
          herdr-core
          ;
      };
      pkgsFor =
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfree = true;
        };
      desktopPkgsFor =
        system:
        import nixpkgs-desktop {
          inherit system;
          config.allowUnfree = true;
        };
      desktopPackages =
        system:
        lib.optionalAttrs (system == "x86_64-linux") (
          import ./nix/packages {
            pkgs = desktopPkgsFor system;
            inherit packageSources;
          }
        );
      workstationBundles = lib.mapAttrs (
        _: host:
        let
          pkgs = desktopPkgsFor host.system;
        in
        import ./nix/packages/workstation.nix {
          inherit pkgs host;
          inherit (ags.packages.${host.system}) ags;
          applications = desktopPackages host.system;
          graphics = import ./nix/graphics {
            inherit pkgs nixgl;
            settings = host.graphics;
          };
        }
      ) workstations;
      mkHome =
        spec:
        let
          workstation = spec.workstation or false;
          manager = if workstation then home-manager-desktop else home-manager;
        in
        manager.lib.homeManagerConfiguration {
          pkgs = if workstation then desktopPkgsFor spec.system else pkgsFor spec.system;
          extraSpecialArgs = {
            inherit nixgl adm;
            graphicsSettings = spec.graphics or null;
          }
          // lib.optionalAttrs (spec.system == "aarch64-darwin") {
            agentPkgs = desktopPkgsFor spec.system;
            piPackage = pi.packages.${spec.system}.pi;
            hermesPackage = import ./nix/packages/hermes/darwin.nix {
              inherit lib;
              upstream = hermes;
            };
          }
          // lib.optionalAttrs workstation {
            workstationBundle = workstationBundles."${spec.username}@${spec.hostname}";
          };
          modules = [
            ./nix/modules
            spec.profile
            {
              home = { inherit (spec) username homeDirectory; };
              personal.checkout = spec.checkout;
              home.packages =
                lib.optionals (spec.system == "x86_64-linux") [
                  nanosync.packages.${spec.system}.nanosync-desktop
                  self.packages.${spec.system}.herdr-browser
                  self.packages.${spec.system}.herdr-screen
                ]
                ++ lib.optionals (spec.system == "x86_64-linux" && !workstation) [
                  pi.packages.${spec.system}.pi
                  self.packages.${spec.system}.sandbox
                ]
                ++ lib.optionals (spec.system == "aarch64-darwin") [
                  self.packages.${spec.system}.herdr-browser
                  self.packages.${spec.system}.herdr-screen
                ];
            }
            (
              { config, ... }:
              {
                # The packages carry the mods that belong to their version.
                home.file = lib.mkIf (config.personal.herdr.enable && self.packages.${spec.system} ? herdr-screen) (
                  lib.genAttrs' [ "browser" "screen" ] (
                    name:
                    lib.nameValuePair "${config.personal.paths.herdr}/mods/${name}-pane" {
                      source = "${self.packages.${spec.system}."herdr-${name}"}/share/herdr/mods/${name}-pane";
                    }
                  )
                );
              }
            )
          ];
        };
      homes = lib.mapAttrs (_: mkHome) hosts;
    in
    {
      homeManagerModules.default = import ./nix/modules;
      homeConfigurations = homes;

      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        desktopPackages system
        // lib.mapAttrs' (
          name: host: lib.nameValuePair "${host.hostname}-apps" workstationBundles.${name}
        ) (lib.filterAttrs (_: host: host.system == system) workstations)
        // lib.optionalAttrs (system == "aarch64-darwin") {
          herdr-browser = import ./nix/packages/herdr/browser.nix {
            pkgs = desktopPkgsFor system;
            source = packageSources.herdr-browser;
          };
          herdr-screen = import ./nix/packages/herdr/screen.nix {
            pkgs = desktopPkgsFor system;
            source = packageSources.herdr-browser;
          };
        }
        // lib.optionalAttrs (pkgs.stdenv.hostPlatform.isLinux) {
          ags-desktop = ags.packages.${system}.ags;
        }
        // {
          home-manager = home-manager.packages.${system}.home-manager;
          home-manager-desktop = home-manager-desktop.packages.${system}.home-manager;
          default = self.packages.${system}.home-manager;
          blood = pkgs.callPackage ./nix/packages/blood.nix { };
          prepare-home = pkgs.writeShellApplication {
            name = "prepare-home";
            runtimeInputs = [
              pkgs.python3
              pkgs.nix
            ];
            text = ''exec python3 ${./scripts/prepare-home.py} "$@"'';
          };
        }
      );
      apps = forAllSystems (system: {
        default = self.apps.${system}.home-manager;
        home-manager = {
          type = "app";
          program = "${self.packages.${system}.home-manager}/bin/home-manager";
        };
        prepare-home = {
          type = "app";
          program = "${self.packages.${system}.prepare-home}/bin/prepare-home";
        };
      });
      formatter = forAllSystems (system: (pkgsFor system).nixfmt-rfc-style);
      devShells = forAllSystems (system: {
        default = (pkgsFor system).mkShell {
          packages = with (pkgsFor system); [
            nixfmt-rfc-style
            statix
            deadnix
            python3
            bun
            lua
          ];
        };
      });
      checks = forAllSystems (
        system:
        lib.mapAttrs' (
          name: home:
          lib.nameValuePair ("home-" + lib.replaceStrings [ "@" ] [ "-" ] name) home.activationPackage
        ) (lib.filterAttrs (name: _: hosts.${name}.system == system) homes)
        // lib.mapAttrs' (
          name: host:
          lib.nameValuePair "${host.hostname}-workstation-contract" (
            import ./nix/tests/workstation-contract.nix {
              pkgs = desktopPkgsFor system;
              bundle = workstationBundles.${name};
            }
          )
        ) (lib.filterAttrs (_: host: host.system == system) workstations)
        // lib.optionalAttrs ((pkgsFor system).stdenv.hostPlatform.isLinux) {
          all-modules =
            (mkHome {
              inherit system;
              username = "firesquid";
              homeDirectory = "/home/firesquid";
              checkout = "/home/firesquid/sysdef";
              profile = { ... }: {
                imports = [ ./nix/profiles/workstation.nix ];
                personal.modules.gamedev.enable = true;
              };
            }).activationPackage;
        }
        // {
          migration-tests =
            (pkgsFor system).runCommand "home-migration-tests"
              {
                nativeBuildInputs = [ (pkgsFor system).python3 ];
              }
              ''
                export HOME="$TMPDIR/home"
                export PREPARE_HOME_SCRIPT=${./scripts/prepare-home.py}
                mkdir -p "$HOME"
                python3 ${./test/prepare_home_test.py}
                touch "$out"
              '';
        }
        // lib.optionalAttrs (system == "x86_64-linux") {
          cfbdb-backup = (pkgsFor system).runCommand "cfbdb-backup-tests"
            { nativeBuildInputs = [ (pkgsFor system).bun ]; }
            ''
              export HOME="$TMPDIR"
              bun test ${./nix/packages/cfbdb-backup}
              touch "$out"
            '';
          minibox-desktop = import ./nix/tests/minibox-desktop.nix {
            pkgs = pkgsFor system;
            home = homes."firesquid@minibox-one".config;
          };
          nanosync =
            let
              package = self.packages.${system}.nanosync;
            in
            assert lib.all (bundle: builtins.elem "nanosync-desktop" bundle.managedPackages) (
              builtins.attrValues workstationBundles
            );
            assert builtins.elem (toString package) (
              map toString homes."firesquid@minibox-one".config.home.packages
            );
            (pkgsFor system).runCommand "nanosync-smoke" { } ''
              ${package}/bin/nanosync --help > "$out"
              grep -q 'Usage: nanosync' "$out"
            '';
          desktop-contract = import ./nix/tests/desktop-contract.nix {
            pkgs = desktopPkgsFor system;
            inherit packageSources;
            hosts = workstations;
            outputs = self;
            homes = lib.mapAttrs (name: _: homes.${name}.config) workstations;
            bundles = workstationBundles;
          };
          ags-bundle =
            (desktopPkgsFor system).runCommand "sysdef-ags-bundle"
              {
                nativeBuildInputs = [ self.packages.${system}.ags-desktop ];
              }
              ''
                ags bundle ${
                  # The monitor dialog shares its layout code with a script.
                  lib.fileset.toSource {
                    root = ./.;
                    fileset = lib.fileset.unions [
                      ./ags
                      ./scripts/monitor-layout.ts
                    ];
                  }
                }/ags/app.tsx "$out" --gtk 4
                test -s "$out"
              '';
          graphics-wrapper = import ./nix/tests/graphics-wrapper.nix {
            pkgs = desktopPkgsFor system;
            inherit nixgl;
          };
          desktop-apps = import ./nix/packages/desktop-apps/checks.nix {
            pkgs = desktopPkgsFor system;
          };
          browser-use = self.packages.${system}.browser-use.tests.smoke;
          md-to-pdf = self.packages.${system}.md-to-pdf.tests.render;
          excalidraw = self.packages.${system}.tommy-excalidraw-cli.tests.render;
          hermes-launcher = self.packages.${system}.hermes.tests.launcher;
          hermes-opus = self.packages.${system}.hermes.tests.opus;
        }
      );
    };
}
