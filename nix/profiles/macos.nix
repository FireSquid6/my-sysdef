{
  pkgs,
  agentPkgs,
  piPackage,
  hermesPackage,
  ...
}:
{
  imports = [ ./core.nix ];

  # Share the workstation's Bun pin for the Herdr scripts.
  nixpkgs.overlays = [ (_final: _prev: { inherit (agentPkgs) bun; }) ];

  # Keep macOS in charge of the login shell, the window system and services.
  # Bash and Fish configs are available if those shells are started explicitly.
  # Use a dedicated app link rather than requesting App Management permissions.
  targets.darwin = {
    copyApps.enable = false;
    linkApps.enable = true;
  };
  personal.managedLinks = {
    ".config/alacritty/alacritty.toml" = "dotfiles/alacritty-macos.toml";
    ".config/alacritty/sysdef-shared.toml" = "dotfiles/alacritty.toml";
    ".config/kitty/kitty.conf" = "dotfiles/kitty.conf";
    ".vimrc" = "dotfiles/vimrc";
  };
  home.packages =
    (with pkgs; [
      alacritty
      kitty
      nerd-fonts.jetbrains-mono
      terminal-notifier
      jq
      ripgrep
      fd
      fzf
      uv
      pnpm
    ])
    ++ [
      # Match the shared Pi and OpenCode configs' agent/plugin APIs.
      piPackage
      agentPkgs.claude-code
      agentPkgs.opencode
      hermesPackage
    ];
}
