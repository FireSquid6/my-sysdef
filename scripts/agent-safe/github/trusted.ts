import fs from "node:fs";
// Mutable project code must never become a privileged host subprocess helper.
export function assertImmutableGithubCode(): void {
  if (
    !import.meta.dir.startsWith("/nix/store/") ||
    !fs.realpathSync(import.meta.dir).startsWith("/nix/store/")
  )
    throw Error("Host GitHub broker requires its immutable Nix package");
}
