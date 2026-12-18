"""Deterministic fake-credential policy and source-integrity checks."""
import base64
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from store import Store, decode, encode, selected, validate_refresh


@contextmanager
def opened_store(original, client="pi", provider="anthropic"):
    with tempfile.TemporaryDirectory(prefix="authfs-receipt-policy-") as root:
        directory = Path(root) / "credentials" if client == "claude" else Path(root)
        directory.mkdir(mode=0o700, exist_ok=True)
        source = directory / (".credentials.json" if client == "claude" else "auth.json")
        source.write_bytes(encode(original))
        source.chmod(0o600)
        store = Store(root, provider, client)
        try:
            for key in store.lock_paths:
                store.mkdir_lock(key)
            yield store, source
        finally:
            store.close()


class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.wall_ns = 1000000000000
        wall = patch("store.time.time_ns", side_effect=lambda: self.wall_ns)
        wall.start()
        self.addCleanup(wall.stop)
        self.original = {"anthropic": {"type": "oauth", "access": "sk-ant-oat01-fixture-access", "refresh": "fixture-refresh",
                                       "expires": 0, "metadata": {"enabled": True}},
                         "other": {"type": "api_key", "key": "fixture-other"}}
        self.view = {"anthropic": dict(self.original["anthropic"])}

    def authorize(self, store, candidate, refresh_ttl=None):
        _, raw, _ = store.view()
        original = store.credential(raw)
        credential = store.credential(encode(candidate))
        claude = store.client == "claude"
        access, refresh, expires = ("accessToken", "refreshToken", "expiresAt") if claude else ("access", "refresh", "expires")
        early = 300000 if store.client == "pi" and store.provider == "anthropic" else 0
        nonce = store.begin_refresh(hashlib.sha256(original[refresh].encode()).hexdigest(),
                                    " ".join(original["scopes"]) if claude else None)
        receipt = {"access": credential[access], "refresh": credential[refresh], "expiresInMs": 3600000, "earlyExpiryMs": early}
        if refresh_ttl is not None:
            receipt["refreshExpiresInMs"] = refresh_ttl
        store.commit_receipt(nonce, receipt)
        key = "claudeAiOauth" if claude else store.provider
        candidate[key][expires] = self.wall_ns // 1000000 + 3600000 - early
        if refresh_ttl is not None:
            candidate[key]["refreshTokenExpiresAt"] = self.wall_ns // 1000000 + refresh_ttl
        return nonce

    def test_rotation_preserves_other_state(self):
        self.view["anthropic"].update(access="sk-ant-oat01-fixture-new", refresh="fixture-rotated", expires=123)
        result = decode(validate_refresh(self.original, encode(self.view), "anthropic"))
        self.assertEqual(result["other"], self.original["other"])
        self.assertEqual(result["anthropic"]["metadata"], {"enabled": True})

    def test_codex_retains_jwt_account_claim(self):
        def token(account):
            claims = encode({"https://api.openai.com/auth": {"chatgpt_account_id": account}})
            return "e30." + base64.urlsafe_b64encode(claims).decode().rstrip("=") + ".fixture"
        credential = {"type": "oauth", "access": token("fixture-account"), "refresh": "fixture-refresh",
                      "expires": 0, "accountId": "fixture-account"}
        original = {"openai-codex": credential}
        candidate = {"openai-codex": {**credential, "expires": 123}}
        validate_refresh(original, encode(candidate), "openai-codex")
        for bad in [token("other-account"), "not-jwt", "e30.e30.fixture", "e30.***.fixture"]:
            candidate["openai-codex"]["access"] = bad
            with self.assertRaises(ValueError):
                validate_refresh(original, encode(candidate), "openai-codex")

    def test_literal_key_is_read_only_without_substitution(self):
        original = {"anthropic": {"type": "api_key", "key": "sk-ant-api03-fixture-key"}, "other": {"value": "hidden"}}
        with tempfile.TemporaryDirectory(prefix="authfs-literal-policy-") as root:
            source = Path(root) / "auth.json"
            source.write_bytes(encode(original))
            source.chmod(0o400)
            store = Store(root, "anthropic")
            try:
                view, baseline, info = store.view()
                self.assertTrue(store.read_only)
                self.assertEqual(decode(view), {"anthropic": original["anthropic"]})
                store.mkdir_lock()
                with self.assertRaises(ValueError):
                    store.commit(baseline, (info.st_dev, info.st_ino), view)
                self.assertEqual(source.read_bytes(), baseline)
            finally:
                store.close()
        for key in ["!fixture", "$ANTHROPIC_API_KEY", "sk-ant-oat01-fixture", ""]:
            original["anthropic"]["key"] = key
            with self.assertRaises(ValueError):
                selected(original, "anthropic")

    def test_complete_snapshot_from_short_reads(self):
        with patch("store.os.read", side_effect=[b'{"value":', b'1}', b'']):
            self.assertEqual(Store.read_all(123), b'{"value":1}')
        chunks = [b"a" * 65536] * 16 + [b"x"]
        with patch("store.os.read", side_effect=chunks), self.assertRaises(ValueError):
            Store.read_all(123)

    def test_json_number_types_and_boolean_distinction(self):
        self.original["anthropic"]["expires"] = 0.0
        self.original["anthropic"]["metadata"] = {"values": [1.0, True]}
        self.view["anthropic"].update(expires=42, metadata={"values": [1, True]})
        validate_refresh(self.original, encode(self.view), "anthropic")
        self.view["anthropic"]["metadata"]["values"][1] = 1
        with self.assertRaises(ValueError):
            validate_refresh(self.original, encode(self.view), "anthropic")

    def test_rejected_mutations(self):
        for proposed in [b"", b"{}", b"\x00", b"{", b"[]", b"x" * (1024 * 1024 + 1),
                         b'{"anthropic":{},"anthropic":{}}']:
            with self.subTest(size=len(proposed)), self.assertRaises((ValueError, UnicodeError)):
                validate_refresh(self.original, proposed, "anthropic")
        for field, value in [("type", "api_key"), ("key", "!touch /tmp/poison"), ("refresh", 7),
                             ("expires", False), ("expires", 10 ** 400), ("metadata", {"enabled": 1}), ("access", ""), ("access", "sk-ant-api03-fixture-key"), ("access", "é" * 32769)]:
            candidate = decode(encode(self.view))
            candidate["anthropic"][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                validate_refresh(self.original, encode(candidate), "anthropic")
        for raw in [b'{"anthropic":{"expires":NaN}}', b'{"anthropic":{"expires":Infinity}}', b'{"anthropic":{"expires":1e309}}', b'\xff']:
            with self.assertRaises((ValueError, UnicodeError)):
                validate_refresh(self.original, raw, "anthropic")

    def test_claude_atomic_policy_and_both_native_locks(self):
        original = {"claudeAiOauth": {"accessToken": "fixture-access", "refreshToken": "fixture-refresh", "expiresAt": 0,
                                     "scopes": ["user:inference"], "subscriptionType": "max"},
                    "other": {"command": "fixture-must-not-change"}}
        candidate = {"claudeAiOauth": {**original["claudeAiOauth"], "accessToken": "fixture-new", "expiresAt": 123}}
        for bad in [{"apiKeyHelper": "!fixture"},
                    {"claudeAiOauth": {**candidate["claudeAiOauth"], "scopes": ["user:admin"]}}]:
            with self.assertRaises(ValueError):
                validate_refresh(original, encode(bad), "anthropic", "claude")
        with tempfile.TemporaryDirectory(prefix="authfs-claude-policy-") as root:
            directory = Path(root) / "credentials"
            directory.mkdir(mode=0o700)
            source = directory / ".credentials.json"
            source.write_bytes(encode(original))
            source.chmod(0o600)
            store = Store(root, "anthropic", "claude")
            try:
                _, baseline, info = store.view()
                identity = (info.st_dev, info.st_ino)
                store.mkdir_lock()
                with self.assertRaises(FileNotFoundError):
                    store.commit_atomic(baseline, identity, encode(candidate))
                self.assertEqual(source.read_bytes(), baseline)
                store.mkdir_lock("legacy")
                with self.assertRaises(FileNotFoundError):
                    store.commit_atomic(baseline, identity, encode(candidate))
                store.mkdir_lock("storage")
                self.authorize(store, candidate)
                store.commit_atomic(baseline, identity, encode(candidate))
                self.assertNotEqual(source.stat().st_ino, info.st_ino)
                self.assertEqual(decode(source.read_bytes()), {**original, **candidate})
                self.assertFalse(any(path.name.startswith(".agent-safe-authfs-") for path in directory.iterdir()))
                with self.assertRaises((OSError, ValueError)):
                    store.commit_atomic(baseline, identity, encode(candidate))
            finally:
                store.close()
            self.assertFalse((directory / ".oauth_refresh.lock").exists())
            self.assertFalse((directory / ".storage-write.lock").exists())
            self.assertFalse((Path(root) / "credentials.lock").exists())

    def test_native_lock_source_integrity(self):
        with tempfile.TemporaryDirectory(prefix="authfs-policy-") as root:
            source = Path(root) / "auth.json"
            source.write_bytes(encode(self.original))
            source.chmod(0o600)
            store = Store(root, "anthropic")
            try:
                view, baseline, info = store.view()
                identity = (info.st_dev, info.st_ino)
                with self.assertRaises(FileNotFoundError):
                    store.commit(baseline, identity, view)
                store.mkdir_lock()
                self.assertTrue((Path(root) / "auth.json.lock").is_dir())
                store.touch_lock(1000000000, 2000000000)
                self.assertEqual((Path(root) / "auth.json.lock").stat().st_mtime_ns, 2000000000)
                with self.assertRaises(ValueError):
                    store.commit(baseline, identity, b"{}")
                self.assertEqual(source.read_bytes(), baseline)
                rotated = decode(view)
                rotated["anthropic"]["access"] = "sk-ant-oat01-fixture-new"
                self.authorize(store, rotated)
                store.commit(baseline, identity, encode(rotated))
                self.assertEqual(source.stat().st_ino, info.st_ino)
                self.assertEqual(decode(source.read_bytes())["other"], self.original["other"])
                with self.assertRaises(OSError):
                    store.commit(baseline, identity, view)
                source.unlink()
                os.mkfifo(source, 0o600)
                with self.assertRaises(ValueError):
                    store.view()
                source.unlink()
                source.symlink_to(Path(root) / "absent")
                with self.assertRaises(OSError):
                    store.view()
                store.remove_lock()
                os.mkdir(Path(root) / "auth.json.lock")
                with self.assertRaises(PermissionError):
                    store.remove_lock()
            finally:
                store.close()
            self.assertTrue((Path(root) / "auth.json.lock").is_dir())

    def test_receipt_rejects_unsolicited_tokens_wrong_hash_and_replay(self):
        with opened_store(self.original) as (store, source):
            view, baseline, info = store.view()
            identity = (info.st_dev, info.st_ino)
            store.commit(baseline, identity, view)
            self.assertEqual(source.read_bytes(), baseline)
            candidate = decode(view)
            candidate["anthropic"]["access"] = "sk-ant-oat01-fixture-new"
            with self.assertRaises(ValueError):
                store.commit(baseline, identity, encode(candidate))
            with self.assertRaises(ValueError):
                store.begin_refresh("0" * 64)
            nonce = self.authorize(store, candidate)
            store.commit(baseline, identity, encode(candidate))
            committed = source.read_bytes()
            with self.assertRaises((ValueError, OSError)):
                store.commit(baseline, identity, encode(candidate))
            with self.assertRaises(ValueError):
                store.commit_receipt(nonce, {})
            self.assertEqual(source.read_bytes(), committed)

    def test_receipt_binds_exact_tokens_and_native_clock(self):
        mutations = [("access", "sk-ant-oat01-fixture-unissued"), ("refresh", "unissued-refresh"), ("expires", 0)]
        for field, value in mutations:
            with self.subTest(field=field), opened_store(self.original) as (store, source):
                view, baseline, info = store.view()
                candidate = decode(view)
                candidate["anthropic"]["access"] = "sk-ant-oat01-fixture-new"
                self.authorize(store, candidate)
                candidate["anthropic"][field] = value
                with self.assertRaises(ValueError):
                    store.commit(baseline, (info.st_dev, info.st_ino), encode(candidate))
                self.assertEqual(source.read_bytes(), baseline)
                self.assertIsNone(store.receipt)
        for calculated_after_pause in (False, True):
            with self.subTest(after_pause=calculated_after_pause), opened_store(self.original) as (store, source):
                view, baseline, info = store.view()
                candidate = decode(view)
                candidate["anthropic"]["access"] = "sk-ant-oat01-fixture-new"
                self.authorize(store, candidate)
                pause_ms = 9 * 60 * 60 * 1000
                self.wall_ns += pause_ms * 1000000
                if calculated_after_pause:
                    candidate["anthropic"]["expires"] += pause_ms
                store.commit(baseline, (info.st_dev, info.st_ino), encode(candidate))
                self.assertEqual(decode(source.read_bytes())["anthropic"], candidate["anthropic"])
        with opened_store(self.original) as (store, source):
            view, baseline, info = store.view()
            candidate = decode(view)
            candidate["anthropic"]["access"] = "sk-ant-oat01-fixture-new"
            self.authorize(store, candidate)
            candidate["anthropic"]["expires"] += 1000000
            with self.assertRaises(ValueError):
                store.commit(baseline, (info.st_dev, info.st_ino), encode(candidate))
            self.assertEqual(source.read_bytes(), baseline)

    def test_receipt_lock_release_source_change_and_inode_replacement(self):
        for change in ("unlock", "source", "replace"):
            with self.subTest(change=change), opened_store(self.original) as (store, source):
                view, baseline, info = store.view()
                candidate = decode(view)
                candidate["anthropic"]["access"] = "sk-ant-oat01-fixture-new"
                self.authorize(store, candidate)
                if change == "unlock":
                    store.remove_lock()
                    store.mkdir_lock()
                elif change == "source":
                    changed = decode(baseline)
                    changed["other"]["key"] = "outside-update"
                    source.write_bytes(encode(changed))
                else:
                    replacement = source.with_name("replacement")
                    replacement.write_bytes(baseline)
                    replacement.chmod(0o600)
                    replacement.replace(source)
                expected = source.read_bytes()
                with self.assertRaises((ValueError, OSError)):
                    store.commit(baseline, (info.st_dev, info.st_ino), encode(candidate))
                self.assertEqual(source.read_bytes(), expected)
                self.assertIsNone(store.receipt)

    def test_inflight_cancel_margin_and_scope_are_host_bound(self):
        with opened_store(self.original) as (store, source):
            digest = hashlib.sha256(b"fixture-refresh").hexdigest()
            nonce = store.begin_refresh(digest)
            with self.assertRaises(ValueError):
                store.begin_refresh(digest)
            with self.assertRaises(ValueError):
                store.commit_receipt(nonce, {"access": "sk-ant-oat01-fixture-new", "refresh": "fixture-new",
                                            "expiresInMs": 3600000, "earlyExpiryMs": 0})
            self.assertIsNone(store.receipt)
            nonce = store.begin_refresh(digest)
            self.wall_ns += 9 * 60 * 60 * 1000000000
            store.commit_receipt(nonce, {"access": "sk-ant-oat01-fixture-new", "refresh": "fixture-new",
                                         "expiresInMs": 3600000, "earlyExpiryMs": 300000})
            store.cancel_receipt(nonce)
            store.cancel_receipt(nonce)
            with self.assertRaises(ValueError):
                store.commit_receipt(nonce, {})
            with self.assertRaises(ValueError):
                store.begin_refresh(digest, "user:inference")
            self.assertEqual(source.read_bytes(), encode(self.original))

    def test_outside_inplace_write_uses_stable_view_but_never_stale_signing(self):
        with opened_store(self.original) as (store, source):
            store.remove_lock()
            cached = store.view()
            outside = source.with_name("auth.json.lock")
            outside.mkdir(mode=0o700)
            try:
                source.write_bytes(b"")
                self.assertEqual(store.view(), cached)
                with self.assertRaises(FileExistsError):
                    store.inference_binding()
                changed = decode(cached[1])
                changed["anthropic"]["access"] = "sk-ant-oat01-outside-updated"
                source.write_bytes(encode(changed))
                self.assertEqual(store.view(), cached)
            finally:
                outside.rmdir()
            binding = store.inference_binding()
            self.assertEqual(binding["headers"], {"authorization": "Bearer sk-ant-oat01-outside-updated"})
            self.assertEqual(decode(store.view()[0])["anthropic"], changed["anthropic"])

    def test_authoritative_codex_response_cannot_change_account(self):
        def token(account):
            raw = encode({"https://api.openai.com/auth": {"chatgpt_account_id": account}})
            return "e30." + base64.urlsafe_b64encode(raw).decode().rstrip("=") + ".fixture"
        original = {"openai-codex": {"type": "oauth", "access": token("fixture-account"), "refresh": "fixture-refresh",
                                   "expires": 0, "accountId": "fixture-account"}}
        with opened_store(original, provider="openai-codex") as (store, source):
            nonce = store.begin_refresh(hashlib.sha256(b"fixture-refresh").hexdigest())
            with self.assertRaises(ValueError):
                store.commit_receipt(nonce, {"access": token("different-account"), "refresh": "fixture-new",
                                            "expiresInMs": 3600000, "earlyExpiryMs": 0})
            self.assertIsNone(store.receipt)
            self.assertEqual(source.read_bytes(), encode(original))

    def test_claude_optional_expiry_only_from_authoritative_ttl(self):
        for existing in (False, True):
            for supplied in (False, True):
                original = {"claudeAiOauth": {"accessToken": "fixture-access", "refreshToken": "fixture-refresh",
                            "expiresAt": 0, "scopes": ["user:inference"]}, "other": {"untouched": True}}
                if existing:
                    original["claudeAiOauth"]["refreshTokenExpiresAt"] = 9000000
                with self.subTest(existing=existing, supplied=supplied), opened_store(original, "claude") as (store, source):
                    view, baseline, info = store.view()
                    digest = hashlib.sha256(b"fixture-refresh").hexdigest()
                    with self.assertRaises(ValueError):
                        store.begin_refresh(digest, "user:profile")
                    candidate = decode(view)
                    candidate["claudeAiOauth"]["accessToken"] = "fixture-new"
                    self.authorize(store, candidate, 7200000 if supplied else None)
                    store.commit_atomic(baseline, (info.st_dev, info.st_ino), encode(candidate))
                    self.assertEqual(decode(source.read_bytes()), {**original, **candidate})
        original["claudeAiOauth"].pop("refreshTokenExpiresAt")
        with opened_store(original, "claude") as (store, source):
            view, baseline, info = store.view()
            candidate = decode(view)
            candidate["claudeAiOauth"]["accessToken"] = "fixture-new"
            self.authorize(store, candidate)
            candidate["claudeAiOauth"]["refreshTokenExpiresAt"] = 8200000
            with self.assertRaises(ValueError):
                store.commit_atomic(baseline, (info.st_dev, info.st_ino), encode(candidate))
            self.assertEqual(source.read_bytes(), baseline)


if __name__ == "__main__":
    unittest.main()
