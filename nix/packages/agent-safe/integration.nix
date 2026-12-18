{ pkgs, helperBun }:
let
  source = ../../../scripts/agent-safe;
  bunConfig = pkgs.writeText "agent-safe-bunfig.toml" "";
in
pkgs.runCommand "agent-safe-integration"
  {
    outputs = [
      "out"
      "helpers"
    ];
    nativeBuildInputs = [
      helperBun
      pkgs.makeWrapper
    ];
    meta.platforms = pkgs.lib.platforms.linux;
  }
  ''
    mkdir -p auth adapters session approvals opencode-auth github "$out/lib" "$out/bin" "$helpers/bin"
    cp ${source + "/auth/bootstrap.ts"} auth/bootstrap.ts
    cp ${source + "/auth/pipe-transport.ts"} auth/pipe-transport.ts
    cp ${source + "/auth/tls-relay.ts"} auth/tls-relay.ts
    cp ${source + "/auth/transport.ts"} auth/transport.ts
    cp ${source + "/adapters/index.ts"} adapters/index.ts
    cp ${source + "/opencode-auth/protocol.ts"} opencode-auth/protocol.ts
    cp ${source + "/session/guest.ts"} session/guest.ts
    cp ${source + "/approvals/request_access.ts"} approvals/request_access.ts
    cp ${source + "/approvals/display.ts"} approvals/display.ts
    cp ${source + "/approvals/relay.ts"} approvals/relay.ts
    cp ${source + "/github/relay.ts"} github/relay.ts
    cp ${source + "/github/request.ts"} github/request.ts
    cp ${source + "/github/worker-protocol.ts"} github/worker-protocol.ts
    cp ${source + "/github/parser.ts"} github/parser.ts
    cp ${source + "/github/streams.ts"} github/streams.ts
    bun build --target=bun session/guest.ts --outfile "$out/lib/guest.js"
    bun build --target=bun approvals/request_access.ts --outfile "$out/lib/request_access.js"
    makeWrapper ${helperBun}/bin/bun "$out/bin/agent-safe-guest" --add-flags "--no-env-file --config=${bunConfig} $out/lib/guest.js"
    makeWrapper ${helperBun}/bin/bun "$helpers/bin/request_access" --add-flags "--no-env-file --config=${bunConfig} $out/lib/request_access.js"
  ''
