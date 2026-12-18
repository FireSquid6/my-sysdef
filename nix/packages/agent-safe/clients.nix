{ pkgs }:
let
  inherit (pkgs) lib;
  system = pkgs.stdenv.hostPlatform.system;
  platform =
    {
      x86_64-linux = "x64";
      aarch64-linux = "arm64";
    }
    .${system} or (throw "agent-safe clients support x86_64-linux and aarch64-linux only");
  hashes = {
    pi = {
      x64 = "9d3ab63c88f9974b74526b206592f50b2ef6e5858a5016d174a0234b28a6bd82";
      arm64 = "8a481b3a167f8442813e2263b1f6025a99480ac39b1d02f841b4627a8b2aaaba";
    };
    claude = {
      x64 = "61d23f8749136907d586d5b11831ea8a5234d4c1dea40a5e55c33b52e204c6d1";
      arm64 = "20797ebc644dfc47a69865c46d5cf702c7dbedd48d4268063b8828ebd55b39d0";
    };
    opencode = {
      x64 = "09f44302c10fd036912f59c81fd1aef5df45dd06f649197f9dfc9bbe2a79614e";
      arm64 = "5a528f42caf576c6cdece6a191eb273d3db54effa5518e0402684d8f8026aeb6";
    };
  };
  versions = {
    pi = "1.10.0";
    claude = "2.1.232";
    opencode = "2.2.5";
  };
  urls = {
    pi = "https://github.com/earendil-works/pi/releases/download/v${versions.pi}/pi-linux-${platform}.tar.gz";
    claude = "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/${versions.claude}/linux-${platform}/claude";
    opencode = "https://github.com/anomalyco/opencode/releases/download/v${versions.opencode}/opencode-linux-${platform}.tar.gz";
  };
  makeClient =
    name:
    pkgs.stdenvNoCC.mkDerivation {
      pname = "agent-safe-${name}";
      version = versions.${name};
      src = pkgs.fetchurl {
        url = urls.${name};
        sha256 = hashes.${name}.${platform};
      };
      dontUnpack = true;
      dontBuild = true;
      dontStrip = true;
      nativeBuildInputs = [
        pkgs.autoPatchelfHook
        pkgs.makeWrapper
      ];
      buildInputs = [
        pkgs.stdenv.cc.cc.lib
        pkgs.openssl
        pkgs.zlib
      ]
      ++ lib.optionals (name == "pi") [ pkgs.libxcb ];
      installPhase = ''
        runHook preInstall
        mkdir -p "$out/bin" "$out/lib/${name}"
        ${
          if name == "claude" then
            ''
              install -m755 "$src" "$out/lib/claude/claude"
            ''
          else
            ''
              tar -xf "$src" -C "$out/lib/${name}"
            ''
        }
        binary=$(find "$out/lib/${name}" -type f -name '${name}' -print -quit)
        test -n "$binary"
        chmod +x "$binary"
        makeWrapper "$binary" "$out/bin/${name}" ${
          lib.optionalString (
            name == "claude"
          ) "--set DISABLE_AUTOUPDATER 1 --set DISABLE_INSTALLATION_CHECKS 1"
        }
        runHook postInstall
      '';
      passthru.origin = {
        url = urls.${name};
        sha256 = hashes.${name}.${platform};
        version = versions.${name};
      };
      meta = {
        description = "Pinned official ${name} artifact for agent-safe";
        platforms = [
          "x86_64-linux"
          "aarch64-linux"
        ];
        mainProgram = name;
        license = if name == "claude" then lib.licenses.unfree else lib.licenses.mit;
        sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      };
    };
in
lib.genAttrs [ "pi" "claude" "opencode" ] makeClient
