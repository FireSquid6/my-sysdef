{ pkgs }:
let
  graphql = pkgs.fetchurl {
    url = "https://registry.npmjs.org/graphql/-/graphql-16.12.0.tgz";
    hash = "sha512-DKKrynuQRne0PNpEbzuEdHlYOMksHSUI8Zc9Unei5gTsMNA2/vMpoMz/yKba50pejK56qj98qM0SjYxAKi13gQ==";
  };
in
pkgs.runCommand "agent-safe-node-modules" { } ''
  mkdir -p "$out/graphql"
  tar -xzf ${graphql} --strip-components=1 -C "$out/graphql"
''
