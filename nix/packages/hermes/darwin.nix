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
              // (
                if options.hash == "sha256-K63XPuJtosZQnSNKGCAtfpnRwbKa1+toxZEPMRoExDM=" then
                  { hash = "sha256-JjhpuDOffY/o5e2OHZ+xDc+7iraatFwXgu2VTdT/rFw="; }
                else
                  throw "nix/packages/hermes/darwin.nix: Hermes' Linux pnpm hash is now ${options.hash}; rebuild on mac-mini and update both hashes here."
              )
            );
        }
      );
  }
)
