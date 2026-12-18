{ pkgs }:
let
  python = pkgs.python3.withPackages (ps: [ ps.pyfuse3 ps.trio ]);
  source = builtins.path {
    path = ../../../scripts/agent-safe/authfs;
    name = "agent-safe-authfs-source";
    filter = path: type:
      (type == "directory" && builtins.baseNameOf path == "authfs")
      || (type == "regular" && builtins.elem (builtins.baseNameOf path) [ "daemon.py" "store.py" ]);
  };
in
assert pkgs.stdenv.hostPlatform.isLinux;
pkgs.writeShellScriptBin "agent-safe-authfs" ''
  exec ${pkgs.coreutils}/bin/env -i PATH=/usr/bin ${python}/bin/python3 -I -B ${source}/daemon.py "$@"
''
