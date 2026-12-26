{ pkgs }:
pkgs.writeShellApplication {
  name = "cfbdb-backup";
  runtimeInputs = [ pkgs.bun (pkgs.lib.getBin pkgs.postgresql_18) ];
  text = "exec bun ${./backup.ts}";
}
