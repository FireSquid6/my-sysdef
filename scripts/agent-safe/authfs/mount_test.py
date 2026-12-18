"""Actual kernel FUSE tests, generated credentials only. No sleeps/polling."""
import errno
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

from store import decode, encode
from fixture_rpc import Control


def run(binary):
    with tempfile.TemporaryDirectory(prefix="authfs-mount-") as root:
        parent = Path(root) / "host"
        mount = Path(root) / "view"
        parent.mkdir(mode=0o700)
        mount.mkdir(mode=0o700)
        source = parent / "auth.json"
        original = {"anthropic": {"type": "oauth", "access": "sk-ant-oat01-fixture-access", "refresh": "fixture-refresh", "expires": 0},
                    "other": {"type": "api_key", "key": "fixture-hidden"}}
        source.write_bytes(encode(original))
        source.chmod(0o600)
        (parent / "settings.json").write_text("host settings must not appear")
        daemon = subprocess.Popen([*binary, str(source), "anthropic", str(mount)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            control = Control(daemon)
            assert set(os.listdir(mount)) == {"auth.json"}
            assert decode((mount / "auth.json").read_bytes()) == {"anthropic": original["anthropic"]}
            outside_lock = parent / "auth.json.lock"
            outside_lock.mkdir(mode=0o700)
            try:
                source.write_bytes(b"")
                assert (mount / "auth.json").stat().st_size == len(encode({"anthropic": original["anthropic"]}))
                assert decode((mount / "auth.json").read_bytes()) == {"anthropic": original["anthropic"]}
                source.write_bytes(encode(original))
            finally:
                outside_lock.rmdir()
            assert control.call("getInferenceBinding", {})["headers"] == {
                "authorization": "Bearer " + original["anthropic"]["access"]}
            assert not control.violation, "Healthy outside in-place refresh was mislabeled"
            os.mkdir(parent / "auth.json.lock")
            try:
                os.mkdir(mount / "auth.json.lock")
                raise AssertionError("outside lock did not contend")
            except FileExistsError:
                pass
            try:
                os.rmdir(mount / "auth.json.lock")
                raise AssertionError("outside lock removed")
            except PermissionError:
                pass
            os.rmdir(parent / "auth.json.lock")
            os.mkdir(mount / "auth.json.lock")
            assert (parent / "auth.json.lock").is_dir()
            os.utime(mount / "auth.json.lock", ns=(1000000000, 2000000000))
            assert (parent / "auth.json.lock").stat().st_mtime_ns == 2000000000
            before = source.read_bytes()
            readers = [os.open(mount / "auth.json", os.O_RDONLY) for _ in range(16)]
            try:
                try:
                    os.open(mount / "auth.json", os.O_RDONLY)
                    raise AssertionError("open handle cap not enforced")
                except OSError as error:
                    assert error.errno == errno.EMFILE
            finally:
                for reader in readers:
                    os.close(reader)
            for bad in [b"", b"{", b"{}", b"\x00", encode({"anthropic": {"type": "api_key", "key": "!echo poison"}})]:
                descriptor = os.open(mount / "auth.json", os.O_WRONLY | os.O_TRUNC)
                if bad:
                    os.write(descriptor, bad)
                try:
                    os.close(descriptor)
                    raise AssertionError("invalid close unexpectedly succeeded")
                except PermissionError:
                    pass
                assert source.read_bytes() == before
            descriptor = os.open(mount / "auth.json", os.O_WRONLY | os.O_TRUNC)
            try:
                try:
                    os.open(mount / "auth.json", os.O_WRONLY | os.O_TRUNC)
                    raise AssertionError("concurrent writer accepted")
                except OSError as error:
                    assert error.errno == errno.EBUSY
                offset = 0
                oversized = b"a" * (1024 * 1024 + 1)
                try:
                    while offset < len(oversized):
                        written = os.write(descriptor, oversized[offset:])
                        assert written > 0
                        offset += written
                    raise AssertionError("oversized write accepted")
                except OSError as error:
                    assert error.errno in (errno.EFBIG, errno.EACCES)
            finally:
                try:
                    os.close(descriptor)
                    raise AssertionError("failed oversized handle committed")
                except PermissionError:
                    pass
            assert source.read_bytes() == before
            for action in [lambda: os.symlink("auth.json", mount / "alias"),
                           lambda: os.unlink(mount / "auth.json"),
                           lambda: os.mkdir(mount / "unrelated"),
                           lambda: os.rename(mount / "auth.json", mount / "replacement")]:
                try:
                    action()
                    raise AssertionError("special path mutation accepted")
                except OSError as error:
                    assert error.errno in (errno.EACCES, errno.ENOSYS, errno.EPERM)
            valid = {"anthropic": {**original["anthropic"], "access": "sk-ant-oat01-fixture-rotated", "refresh": "fixture-new", "expires": 42}}
            control.authorize("fixture-refresh", {"access": valid["anthropic"]["access"], "refresh": "fixture-new",
                "expiresInMs": 3600000, "earlyExpiryMs": 300000})
            valid["anthropic"]["expires"] = time.time_ns() // 1000000 + 3600000 - 300000
            descriptor = os.open(mount / "auth.json", os.O_WRONLY | os.O_TRUNC)
            raw = encode(valid)
            midpoint = len(raw) // 2
            os.write(descriptor, raw[:midpoint])
            assert source.read_bytes() == before
            os.write(descriptor, raw[midpoint:])
            os.ftruncate(descriptor, len(raw))
            assert source.read_bytes() == before
            os.close(descriptor)
            assert decode(source.read_bytes()) == {**original, **valid}
            os.rmdir(mount / "auth.json.lock")
            assert not (parent / "auth.json.lock").exists()
            print("PASS actual FUSE: filtering, native shared lock/utimes, synchronous close validation, chunk staging, command denial")
        finally:
            daemon.terminate()
            _, stderr = daemon.communicate()
            subprocess.run(["/usr/bin/fusermount3", "-u", str(mount)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if daemon.returncode != 0:
                raise AssertionError("authfs daemon cleanup failed: " + stderr.decode())


if __name__ == "__main__":
    run(sys.argv[1:])
