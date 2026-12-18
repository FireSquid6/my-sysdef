{ pkgs, helperBun }:
let
  bunConfig = pkgs.writeText "agent-safe-bunfig.toml" "";
in
pkgs.runCommand "agent-safe-scoped-github"
  {
    nativeBuildInputs = [
      helperBun
      pkgs.makeWrapper
    ];
    meta.platforms = pkgs.lib.platforms.linux;
  }
  ''
    mkdir -p github "$out/lib" "$out/bin"
    cp ${../../../scripts/agent-safe/github/guest.ts} github/guest.ts
    cp ${../../../scripts/agent-safe/github/git-remote.ts} github/git-remote.ts
    cp ${../../../scripts/agent-safe/github/parser.ts} github/parser.ts
    cp ${../../../scripts/agent-safe/github/streams.ts} github/streams.ts
    bun build --target=bun github/guest.ts --outfile "$out/lib/gh.js"
    bun build --target=bun github/git-remote.ts --outfile "$out/lib/git-remote.js"
    makeWrapper ${helperBun}/bin/bun "$out/bin/gh" \
      --unset HTTP_PROXY --unset HTTPS_PROXY --unset ALL_PROXY \
      --unset http_proxy --unset https_proxy --unset all_proxy \
      --unset BUN_OPTIONS --unset NODE_OPTIONS \
      --set NO_PROXY 127.0.0.1 --set no_proxy 127.0.0.1 \
      --add-flags "--no-env-file --config=${bunConfig} $out/lib/gh.js"
    makeWrapper ${helperBun}/bin/bun "$out/bin/git-remote-agent-safe" \
      --unset HTTP_PROXY --unset HTTPS_PROXY --unset ALL_PROXY \
      --unset http_proxy --unset https_proxy --unset all_proxy \
      --unset BUN_OPTIONS --unset NODE_OPTIONS \
      --set NO_PROXY 127.0.0.1 --set no_proxy 127.0.0.1 \
      --add-flags "--no-env-file --config=${bunConfig} $out/lib/git-remote.js"
  ''
