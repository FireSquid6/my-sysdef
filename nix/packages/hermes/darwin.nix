{ lib, upstream }:

# The locked Hermes revision pins the Linux pnpm store hash. pnpm fetches
# platform-specific optional dependencies on Apple Silicon, giving a different
# fixed-output hash for the same lockfile. Recheck this when updating Hermes.
upstream.packages.aarch64-darwin.default.override (
  prev:
  let
    inherit (prev.callPackage ({ fetchPnpmDeps }: { inherit fetchPnpmDeps; }) { }) fetchPnpmDeps;
  in
  {
    callPackage =
      file: args:
      prev.callPackage file (
        args
        // lib.optionalAttrs (toString file == "${upstream}/nix/lib.nix") {
          fetchPnpmDeps =
            options:
            fetchPnpmDeps (
              options
              // lib.optionalAttrs (options.hash == "sha256-K63XPuJtosZQnSNKGCAtfpnRwbKa1+toxZEPMRoExDM=") {
                hash = "sha256-JjhpuDOffY/o5e2OHZ+xDc+7iraatFwXgu2VTdT/rFw=";
              }
            );
        }
      );
  }
)
