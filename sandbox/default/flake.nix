{
  description = "Default sandbox tools";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/d4f25a3e562008648d45bcf2d70bcc7422cad84e";
    agentpkgs.url = "github:NixOS/nixpkgs/cdaea047fcab9e534ffff5011e32872ec500665d";
    pi.url = "github:earendil-works/pi/v1.12.0";
    adm = {
      url = "github:FireSquid6/agent-workspace-interface/321cddf16c946e6b8935e3992f65c276893aff66";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };
  outputs = { nixpkgs, agentpkgs, pi, adm, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      agents = import agentpkgs {
        inherit system;
        config.allowUnfreePredicate = pkg: nixpkgs.lib.getName pkg == "claude-code";
      };
    in {
      packages.${system}.sandbox-tools = pkgs.buildEnv {
        name = "default-sandbox-tools";
        paths = [ pi.packages.${system}.pi adm.packages.${system}.adm agents.claude-code agents.opencode ] ++ (with pkgs; [ bun curl git ripgrep foot ]);
        pathsToLink = [ "/bin" "/share" ];
      };
    };
}
