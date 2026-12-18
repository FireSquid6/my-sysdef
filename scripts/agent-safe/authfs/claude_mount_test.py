"""Exact observed Claude temp/write/ftruncate/close/rename ABI on real FUSE."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from store import decode, encode
from fixture_rpc import Control


def run(binary):
    with tempfile.TemporaryDirectory(prefix="authfs-claude-mount-") as root:
        base = Path(root) / "host"
        directory = base / "credentials"
        directory.mkdir(parents=True, mode=0o700)
        base.chmod(0o700)
        mount = Path(root) / "view"
        mount.mkdir(mode=0o700)
        source = directory / ".credentials.json"
        original = {"claudeAiOauth": {"accessToken": "fixture-access", "refreshToken": "fixture-refresh", "expiresAt": 0,
                                     "scopes": ["user:inference"], "subscriptionType": "max"},
                    "other": {"key": "fixture-hidden"}}
        source.write_bytes(encode(original))
        source.chmod(0o600)
        daemon = subprocess.Popen([binary, "--claude", str(source), "anthropic", str(mount)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            control = Control(daemon, "claude")
            assert os.listdir(mount) == ["credentials"]
            try:
                os.mkdir(mount / "credentials")
                raise AssertionError("fixed container unexpectedly created")
            except FileExistsError:
                pass
            target = mount / "credentials/.credentials.json"
            primary = mount / "credentials/.oauth_refresh.lock"
            legacy = mount / "credentials.lock"
            storage = mount / "credentials/.storage-write.lock"
            os.mkdir(primary)
            os.mkdir(legacy)
            os.mkdir(storage)
            assert (directory / ".oauth_refresh.lock").is_dir()
            assert (base / "credentials.lock").is_dir()
            candidate = {"claudeAiOauth": {**original["claudeAiOauth"], "accessToken": "fixture-new", "expiresAt": 123}}
            control.authorize("fixture-refresh", {"access": "fixture-new", "refresh": "fixture-refresh",
                "expiresInMs": 3600000, "earlyExpiryMs": 0}, "user:inference")
            candidate["claudeAiOauth"]["expiresAt"] = time.time_ns() // 1000000 + 3600000
            temporary = mount / "credentials/.credentials.json.tmp.1234abcd"
            before = source.read_bytes()
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            raw = encode(candidate)
            os.write(descriptor, raw)
            os.ftruncate(descriptor, len(raw))
            os.close(descriptor)
            assert source.read_bytes() == before
            os.rename(temporary, target)
            os.chmod(target, 0o600)
            assert decode(source.read_bytes()) == {**original, **candidate}
            assert decode(target.read_bytes()) == candidate
            before = source.read_bytes()
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.write(descriptor, b'{"apiKeyHelper":"!fixture"}')
            try:
                os.close(descriptor)
                raise AssertionError("invalid temp close accepted")
            except PermissionError:
                pass
            try:
                os.rename(temporary, target)
                raise AssertionError("invalid temp rename accepted")
            except PermissionError:
                pass
            assert source.read_bytes() == before
            os.unlink(temporary)
            os.rmdir(storage)
            os.rmdir(legacy)
            os.rmdir(primary)
            print("PASS actual Claude FUSE atomic ABI, selected fields, both host locks, denied helper insertion")
        finally:
            daemon.terminate()
            _, errors = daemon.communicate()
            subprocess.run(["/usr/bin/fusermount3", "-u", str(mount)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if daemon.returncode != 0:
                raise AssertionError(errors.decode())


if __name__ == "__main__":
    run(sys.argv[1])
