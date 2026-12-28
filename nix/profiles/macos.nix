{
  config,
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

  # Keep macOS in charge of the account login shell and services.
  # Use a dedicated app link rather than requesting App Management permissions.
  targets.darwin = {
    copyApps.enable = false;
    linkApps.enable = true;
  };
  personal.managedLinks = {
    ".config/alacritty/alacritty.toml" = "dotfiles/alacritty-macos.toml";
    ".config/alacritty/sysdef-shared.toml" = "dotfiles/alacritty.toml";
    ".vimrc" = "dotfiles/vimrc";
  };
  home.sessionVariables.SHELL = "${config.home.homeDirectory}/.nix-profile/bin/fish";
  home.file.".config/kitty/kitty.conf".text = ''
    include ${config.personal.checkout}/dotfiles/kitty.conf
    shell ${config.home.homeDirectory}/.nix-profile/bin/fish --login
  '';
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
      gh-dash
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
