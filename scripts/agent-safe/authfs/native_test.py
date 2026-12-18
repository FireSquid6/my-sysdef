"""Host daemon + disconnected namespace + unchanged official Pi fixture proof."""
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from store import decode, encode
from fixture_rpc import Control, normalize


def run(binary, bun, pi, scripts, provider="anthropic", client="pi", outside_binary=None, credential_kind="oauth", expiry_variant="absent"):
    assert provider in ("anthropic", "openai-codex")
    assert client in ("pi", "claude")
    codex = provider == "openai-codex"
    claude = client == "claude"
    literal = credential_kind == "api_key"
    assert credential_kind in ("oauth", "api_key")
    assert not literal or (not claude and provider == "anthropic")
    assert expiry_variant in ("absent", "create", "retain") and (claude or expiry_variant == "absent")
    with tempfile.TemporaryDirectory(prefix="authfs-native-", dir="/tmp") as directory:
        root = Path(directory)
        for name in ("host", "private", "outside", "view", "home", "project"):
            (root / name).mkdir(mode=0o700)
        if claude:
            (root / "host/credentials").mkdir(mode=0o700)
        source = root / ("host/credentials/.credentials.json" if claude else "host/auth.json")
        claims = json.dumps({"https://api.openai.com/auth": {"chatgpt_account_id": "fixture-account"}}).encode()
        jwt = "e30." + base64.urlsafe_b64encode(claims).decode().rstrip("=") + ".fixture-signature"
        original = {provider: {"type": "oauth", "access": jwt if codex else "sk-ant-oat01-fixture-expired",
                               "refresh": "fixture-refresh", "expires": 0,
                               **({"accountId": "fixture-account"} if codex else {})},
                    "other": {"type": "api_key", "key": "fixture-hidden-other"}}
        if literal:
            original = {"anthropic": {"type": "api_key", "key": "sk-ant-api03-fixture-native-key"}, "other": original["other"]}
        if claude:
            original = {"claudeAiOauth": {"accessToken": "sk-ant-oat01-fixture-expired", "refreshToken": "fixture-refresh",
                "expiresAt": 0, "scopes": ["user:profile", "user:inference", "user:sessions:claude_code",
                "user:mcp_servers", "user:file_upload"], "subscriptionType": "max", "rateLimitTier": "default_claude_max_5x"},
                "other": original["other"]}
            if expiry_variant == "retain":
                original["claudeAiOauth"]["refreshTokenExpiresAt"] = 5000000000000
        source.write_bytes(encode(original))
        source.chmod(0o400 if literal else 0o600)
        source_inode = source.stat().st_ino
        if not claude:
            for agent in ("host", "private"):
                (root / agent / "settings.json").write_text('{"transport":"sse","retry":{"enabled":false},"quietStartup":true}')
            (root / "private/auth.json").symlink_to(source)
        (root / "settings.json").write_text("{}")
        (root / "mcp.json").write_text('{"mcpServers":{}}')
        subprocess.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-keyout", str(root / "ca.key"), "-out", str(root / "ca.crt"), "-subj", "/CN=authfs-fixture",
                        "-addext", "subjectAltName=DNS:api.anthropic.com,DNS:platform.claude.com,DNS:auth.openai.com,DNS:chatgpt.com"],
                       env={"OPENSSL_CONF": "/dev/null"}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        daemon = subprocess.Popen([*binary, *(["--claude"] if claude else ["--literal-key"] if literal else []), str(source), provider, str(root / "view")],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            control = Control(daemon, client, provider, credential_kind)
            for mode in ("mediated", "outside"):
                command = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
                           "--ro-bind", "/nix/store", "/nix/store", "--ro-bind", "/usr", "/usr",
                           "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
                           "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                           "--bind", str(root), str(root), "--ro-bind", scripts, scripts]
                if mode == "mediated":
                    command += ["--bind", str(root / "view"), str(root / "host")]
                command += ["--clearenv", "--setenv", "PATH", "/usr/bin:/bin", bun,
                            str(Path(scripts) / "authfs/native_fixture.ts"),
                            (outside_binary or pi) if mode == "outside" else pi, str(root), mode, provider, client, credential_kind, expiry_variant]
                child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    if mode == "mediated" and not literal:
                        line = child.stdout.readline()
                        assert line == b"REFRESH_HELD\n", "Expected native refresh synchronization; stderr=" + child.stderr.read().decode()
                        locks = [root / "host/credentials/.oauth_refresh.lock", root / "host/credentials.lock"] if claude else [
                            root / "host/auth.json.lock"]
                        for lock in locks:
                            assert lock.is_dir(), "Canonical host native lock missing"
                            try:
                                os.mkdir(lock)
                                raise AssertionError("Host lock did not contend with namespace lock")
                            except FileExistsError:
                                pass
                        assert source.read_bytes() == encode(original), "Refresh touched source before completion"
                        compact_claims = json.dumps({"https://api.openai.com/auth": {"chatgpt_account_id": "fixture-account"}},
                                                   separators=(",", ":")).encode()
                        new_jwt = "e30." + base64.urlsafe_b64encode(compact_claims).decode().rstrip("=") + ".fixture-signature"
                        response = {"access_token": new_jwt if codex else "sk-ant-oat01-fixture-rotated",
                                    "refresh_token": "fixture-new-refresh", "expires_in": 3600}
                        scopes = original.get("claudeAiOauth", {}).get("scopes", [])
                        if claude:
                            response["scope"] = " ".join(scopes)
                            if expiry_variant == "create":
                                response["refresh_token_expires_in"] = 7200
                        receipt = normalize(bun, str(Path(scripts) / "authfs/normalize_fixture.ts"), client, provider,
                                            "fixture-refresh", response, scopes)
                        control.authorize("fixture-refresh", receipt, " ".join(scopes) if claude else None)
                        child.stdin.write(b"continue\n")
                        child.stdin.flush()
                    output, error = child.communicate()
                    if child.returncode != 0:
                        key = "claudeAiOauth" if claude else provider
                        refresh = "refreshToken" if claude else "refresh"
                        persisted = decode(source.read_bytes())[key].get(refresh) == "fixture-new-refresh"
                        print("fixture persisted rotation:", persisted, file=sys.stderr)
                    assert child.returncode == 0, "Native namespace fixture failed: " + error.decode()
                    print(output.decode().strip())
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.communicate()
                stored = decode(source.read_bytes())
                if claude and mode == "mediated":
                    assert source.stat().st_ino != source_inode
                else:
                    assert source.stat().st_ino == source_inode
                source_inode = source.stat().st_ino
                assert stored["other"] == original["other"]
                key, refresh = ("claudeAiOauth", "refreshToken") if claude else (provider, "refresh")
                if literal:
                    assert stored == original
                    assert source.read_bytes() == encode(original)
                else:
                    assert stored[key][refresh] == "fixture-new-refresh"
                if codex:
                    assert stored[provider]["accountId"] == "fixture-account"
                if claude:
                    assert stored[key]["scopes"] == original[key]["scopes"]
                    if expiry_variant == "create":
                        assert type(stored[key]["refreshTokenExpiresAt"]) in (int, float)
                    elif expiry_variant == "retain":
                        assert stored[key]["refreshTokenExpiresAt"] == original[key]["refreshTokenExpiresAt"]
                    else:
                        assert "refreshTokenExpiresAt" not in stored[key]
                    assert not (root / "host/credentials/.oauth_refresh.lock").exists()
                    assert not (root / "host/credentials/.storage-write.lock").exists()
                    assert not (root / "host/credentials.lock").exists()
                else:
                    assert not (root / "host/auth.json.lock").exists()
            binding = control.call("getInferenceBinding", {})
            selected_record = stored["claudeAiOauth" if claude else provider]
            expected_headers = {"x-api-key": selected_record["key"]} if literal else {
                "authorization": "Bearer " + selected_record["accessToken" if claude else "access"]}
            if codex:
                expected_headers["chatgpt-account-id"] = "fixture-account"
            assert binding["headers"] == expected_headers
            if claude:
                assert binding["scopes"] == scopes
            print("PASS host/namespace same native lock and persisted rotation, unrelated host provider preserved")
        finally:
            daemon.terminate()
            _, diagnostic = daemon.communicate()
            if diagnostic:
                print(diagnostic.decode(), file=sys.stderr)
            subprocess.run(["/usr/bin/fusermount3", "-u", str(root / "view")], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    run([sys.argv[1]], *sys.argv[2:])
