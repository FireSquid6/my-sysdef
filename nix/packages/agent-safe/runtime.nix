{
  pkgs,
  client,
  attributes,
  integration ? null,
  scopedGithub ? null,
}:
let
  clients = import ./clients.nix { inherit pkgs; };
  selected = clients.${client};
  packages = map (
    attribute:
    let
      package = pkgs.lib.attrByPath (pkgs.lib.splitString "." attribute) null pkgs;
    in
    if pkgs.lib.isDerivation package then
      package
    else
      throw "agent-safe profile attribute is not a derivation: ${attribute}"
  ) attributes;
in
pkgs.writeText "agent-safe-runtime.json" (
  builtins.toJSON (
    {
      schema = 1;
      inherit client attributes;
      version = selected.version;
      binary = "${selected}/bin/${client}";
      clientOrigin = selected.origin;
      packageRoots = map toString packages;
      clientRoot = toString selected;
    }
    // pkgs.lib.optionalAttrs (integration != null) {
      inherit (integration) helperBunOrigin;
      integrationRoot = builtins.storePath integration.root;
      helperRoot = builtins.storePath integration.helperRoot;
      helperBinary = "${builtins.storePath integration.root}/bin/agent-safe-guest";
      helperBun = "${builtins.storePath (builtins.dirOf (builtins.dirOf integration.helperBun))}/bin/bun";
    }
    // pkgs.lib.optionalAttrs (scopedGithub != null) {
      githubRoot = builtins.storePath scopedGithub;
      githubBinary = "${builtins.storePath scopedGithub}/bin/gh";
      githubGitRemoteBinary = "${builtins.storePath scopedGithub}/bin/git-remote-agent-safe";
    }
  )
)
