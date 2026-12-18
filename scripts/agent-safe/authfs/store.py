"""Trusted selected-provider refresh policy. Host names never come from guest paths."""
import base64
import errno
import hashlib
import hmac
import json
import math
import os
import secrets
import stat
import sys
import time

MAX_BYTES = 1024 * 1024
MUTABLE = frozenset(("access", "refresh", "expires"))
CLAUDE_MUTABLE = frozenset(("accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt"))
CLOCK_SKEW_MS = 1000


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON member")
        result[key] = value
    return result


def reject_constant(_):
    raise ValueError("nonfinite JSON")


def finite_float(value):
    parsed = float(value)
    if not math.isfinite(parsed):
        raise ValueError("nonfinite JSON number")
    return parsed


def decode(data):
    if not data or len(data) > MAX_BYTES:
        raise ValueError("invalid auth size")
    value = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object,
                       parse_constant=reject_constant, parse_float=finite_float)
    if type(value) is not dict:
        raise ValueError("auth must be an object")
    return value


def encode(value):
    data = json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode()
    if len(data) > MAX_BYTES:
        raise ValueError("auth exceeds size limit")
    return data


def same(left, right):
    if type(left) in (int, float) and type(right) in (int, float):
        return left == right
    if type(left) is not type(right):
        return False
    if type(left) is dict:
        return left.keys() == right.keys() and all(same(left[key], right[key]) for key in left)
    if type(left) is list:
        return len(left) == len(right) and all(same(before, after) for before, after in zip(left, right))
    return left == right


def valid_digest(value):
    return type(value) is str and len(value) == 64 and all(character in "0123456789abcdef" for character in value)


def valid_expiry(value):
    return type(value) in (int, float) and 0 <= value <= 2 ** 53 - 1 and value % 1 == 0


def codex_account(access):
    parts = access.split(".")
    if len(parts) != 3:
        raise ValueError("unsupported Codex access token")
    payload = parts[1].encode("ascii")
    decoded = base64.b64decode(payload + b"=" * (-len(payload) % 4), altchars=b"-_", validate=True)
    claims = decode(decoded).get("https://api.openai.com/auth")
    if type(claims) is not dict or type(claims.get("chatgpt_account_id")) is not str:
        raise ValueError("missing Codex account claim")
    return claims["chatgpt_account_id"]


def canonical_scopes(credential):
    scopes = credential.get("scopes")
    if (type(scopes) is not list or not 1 <= len(scopes) <= 32
            or any(type(scope) is not str or not 1 <= len(scope) <= 128 or not scope.isascii()
                   or any(character.isspace() for character in scope) for scope in scopes)):
        raise ValueError("unsupported native OAuth scopes")
    return list(scopes)


def selected(store, provider, client="pi"):
    key = "claudeAiOauth" if client == "claude" else provider
    credential = store.get(key)
    if type(credential) is not dict:
        raise ValueError("selected native credential required")
    if client == "pi" and credential.get("type") == "api_key":
        value = credential.get("key")
        if (provider != "anthropic" or type(value) is not str or not value
                or len(value.encode("utf-8")) > 65536 or value.startswith("!") or "$" in value or "sk-ant-oat" in value):
            raise ValueError("only an inert literal Anthropic API key is supported")
        return {key: credential}
    if client == "pi" and credential.get("type") != "oauth":
        raise ValueError("selected native credential type unsupported")
    token_fields = ("accessToken", "refreshToken") if client == "claude" else ("access", "refresh")
    for field in token_fields:
        value = credential.get(field)
        if type(value) is not str or not value or len(value.encode("utf-8")) > 65536:
            raise ValueError("invalid OAuth token")
    if client == "pi" and provider == "anthropic" and "sk-ant-oat" not in credential["access"]:
        raise ValueError("Pi Anthropic access must retain the native OAuth token form")
    if client == "pi" and provider == "openai-codex":
        account = credential.get("accountId")
        if type(account) is not str or not account or codex_account(credential["access"]) != account:
            raise ValueError("Codex access must retain the selected account claim")
    expiry = "expiresAt" if client == "claude" else "expires"
    if not valid_expiry(credential.get(expiry)):
        raise ValueError("invalid OAuth expiry")
    if client == "claude" and "refreshTokenExpiresAt" in credential:
        if not valid_expiry(credential["refreshTokenExpiresAt"]):
            raise ValueError("invalid refresh expiry")
    return {key: credential}


def validate_refresh(original, proposed, provider, client="pi"):
    baseline = selected(original, provider, client)
    if client == "pi" and baseline[provider].get("type") == "api_key":
        raise ValueError("literal native API key is read-only")
    candidate = decode(proposed)
    selected(candidate, provider, client)
    if candidate.keys() != baseline.keys():
        raise ValueError("only selected provider may be written")
    key = next(iter(baseline))
    previous, current = baseline[key], candidate[key]
    added_expiry = client == "claude" and current.keys() == previous.keys() | {"refreshTokenExpiresAt"}
    if previous.keys() != current.keys() and not added_expiry:
        raise ValueError("credential fields cannot be added or removed")
    mutable = CLAUDE_MUTABLE if client == "claude" else MUTABLE
    for field in previous:
        if field not in mutable and not same(previous[field], current[field]):
            raise ValueError("credential metadata cannot change")
    merged = dict(original)
    merged[key] = current
    return encode(merged)


def open_directory(path):
    if not os.path.isabs(path) or os.path.normpath(path) != path:
        raise ValueError("canonical absolute directory required")
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for component in path.split("/")[1:]:
            if not component:
                continue
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                            dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
            info = os.fstat(descriptor)
            sticky_root = info.st_uid == 0 and info.st_mode & stat.S_ISVTX
            if info.st_uid not in (0, os.getuid()) or (info.st_mode & 0o022 and not sticky_root):
                raise ValueError("untrusted auth directory ancestor")
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


class Store:
    def __init__(self, parent, provider, client="pi"):
        if client not in ("pi", "claude") or provider not in ("anthropic", "openai-codex"):
            raise ValueError("unsupported native auth provider")
        if client == "claude" and provider != "anthropic":
            raise ValueError("unsupported Claude provider")
        self.parent = open_directory(parent)
        self.source_dir = self.parent
        self.provider = provider
        self.client = client
        self.filename = "auth.json" if client == "pi" else ".credentials.json"
        self.locks = {}
        self.read_only = False
        self.lock_generation = 0
        self.receipt = None
        self.cached_view = None
        try:
            if client == "claude":
                self.source_dir = os.open("credentials", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                                          dir_fd=self.parent)
                for descriptor in (self.parent, self.source_dir):
                    info = os.fstat(descriptor)
                    if info.st_uid != os.getuid() or info.st_mode & 0o077:
                        raise ValueError("dedicated private Claude auth directories required")
            self.lock_paths = {"primary": (self.source_dir,
                                          "auth.json.lock" if client == "pi" else ".oauth_refresh.lock")}
            if client == "claude":
                self.lock_paths["legacy"] = (self.parent, "credentials.lock")
                self.lock_paths["storage"] = (self.source_dir, ".storage-write.lock")
            if client == "pi":
                self.mkdir_lock()
            try:
                raw, info = self.snapshot()
                record = selected(decode(raw), provider, client)
                self.read_only = client == "pi" and record[provider].get("type") == "api_key"
                if not self.read_only and not info.st_mode & 0o200:
                    raise ValueError("OAuth source must be writable")
                self.cached_view = (encode(record), raw, info)
            finally:
                if client == "pi" and "primary" in self.locks:
                    self.remove_lock()
        except BaseException:
            self.close()
            raise

    def open_source(self, flags=os.O_RDONLY):
        safe_flags = flags | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
        descriptor = os.open(self.filename, safe_flags, dir_fd=self.source_dir)
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            os.close(descriptor)
            raise ValueError("auth source must be private owned single-link regular file")
        return descriptor

    @staticmethod
    def read_all(descriptor):
        data = bytearray()
        while len(data) <= MAX_BYTES:
            chunk = os.read(descriptor, min(65536, MAX_BYTES + 1 - len(data)))
            if not chunk:
                return bytes(data)
            data.extend(chunk)
        raise ValueError("auth exceeds size limit")

    def snapshot(self):
        descriptor = self.open_source()
        try:
            info = os.fstat(descriptor)
            raw = self.read_all(descriptor)
            decode(raw)
            return raw, info
        finally:
            os.close(descriptor)

    def view(self):
        acquired = False
        if self.client == "pi":
            if "primary" not in self.locks:
                try:
                    self.mkdir_lock()
                    acquired = True
                except FileExistsError:
                    return self.cached_view
            self.owns_lock()
        try:
            raw, info = self.snapshot()
            record = selected(decode(raw), self.provider, self.client)
            read_only = self.client == "pi" and record[self.provider].get("type") == "api_key"
            if read_only != self.read_only:
                raise ValueError("native authentication type changed")
            self.cached_view = (encode(record), raw, info)
            return self.cached_view
        finally:
            if acquired:
                self.remove_lock()

    def lock_info(self, key="primary"):
        directory, name = self.lock_paths[key]
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise PermissionError(errno.EACCES, "invalid native lock")
        return info

    def owns_lock(self, key="primary"):
        info = self.lock_info(key)
        owned = self.locks.get(key)
        if owned is None or owned["identity"] != (info.st_dev, info.st_ino):
            raise PermissionError(errno.EACCES, "native lock not owned by view")
        return info

    def owns_all_locks(self):
        for key in self.lock_paths:
            self.owns_lock(key)

    def mkdir_lock(self, key="primary"):
        directory, name = self.lock_paths[key]
        os.mkdir(name, 0o700, dir_fd=directory)
        descriptor = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                             dir_fd=directory)
        info = os.fstat(descriptor)
        previous = self.locks.pop(key, None)
        if previous is not None:
            os.close(previous["fd"])
        self.lock_generation += 1
        self.locks[key] = {"fd": descriptor, "identity": (info.st_dev, info.st_ino), "generation": self.lock_generation}
        if key in self.oauth_lock_keys():
            self.clear_receipt()

    def remove_lock(self, key="primary"):
        self.clear_receipt()
        self.owns_lock(key)
        directory, name = self.lock_paths[key]
        os.rmdir(name, dir_fd=directory)
        os.close(self.locks.pop(key)["fd"])

    def touch_lock(self, atime, mtime, key="primary"):
        self.owns_lock(key)
        os.utime(self.locks[key]["fd"], ns=(atime, mtime))

    def oauth_lock_keys(self):
        return ("primary", "legacy") if self.client == "claude" else ("primary",)

    def oauth_lock_state(self):
        state = {}
        for key in self.oauth_lock_keys():
            self.owns_lock(key)
            state[key] = self.locks[key]["generation"]
        return state

    def credential(self, raw):
        key = "claudeAiOauth" if self.client == "claude" else self.provider
        return selected(decode(raw), self.provider, self.client)[key]

    @staticmethod
    def source_identity(info):
        return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid, info.st_nlink)

    def clear_receipt(self):
        previous, self.receipt = self.receipt, None
        if previous is not None:
            os.close(previous["source_fd"])

    def begin_refresh(self, old_refresh_sha256, requested_scope=None):
        if self.read_only or not valid_digest(old_refresh_sha256):
            raise ValueError("invalid refresh transaction")
        if self.receipt is not None:
            raise ValueError("refresh transaction already active")
        locks = self.oauth_lock_state()
        raw, info = self.snapshot()
        credential = self.credential(raw)
        refresh = credential["refreshToken" if self.client == "claude" else "refresh"]
        if self.client == "claude":
            scopes = canonical_scopes(credential)
            if requested_scope != " ".join(scopes):
                raise ValueError("native refresh scope mismatch")
        elif requested_scope is not None:
            raise ValueError("Pi refresh scope is unsupported")
        digest = hashlib.sha256(refresh.encode("utf-8")).hexdigest()
        if not hmac.compare_digest(old_refresh_sha256, digest):
            raise ValueError("canonical refresh does not match")
        descriptor = self.checked_source(raw, (info.st_dev, info.st_ino))
        nonce = secrets.token_hex(32)
        self.receipt = {"nonce": nonce, "source_fd": descriptor, "raw": raw, "identity": self.source_identity(info),
                        "locks": locks, "authorized": False}
        return nonce

    def current_receipt(self, nonce):
        receipt = self.receipt
        try:
            if receipt is None or not valid_digest(nonce) or not hmac.compare_digest(nonce, receipt["nonce"]):
                raise ValueError("unknown refresh transaction")
            if self.oauth_lock_state() != receipt["locks"]:
                raise ValueError("refresh lock generation changed")
            raw, info = self.snapshot()
            if raw != receipt["raw"] or self.source_identity(info) != receipt["identity"]:
                raise ValueError("canonical refresh source changed")
            return receipt
        except BaseException:
            self.clear_receipt()
            raise

    def commit_receipt(self, nonce, tokens):
        receipt = self.current_receipt(nonce)
        try:
            if receipt["authorized"]:
                raise ValueError("refresh receipt already authorized")
            required = {"access", "refresh", "expiresInMs", "earlyExpiryMs"}
            if type(tokens) is not dict or not required <= tokens.keys() or tokens.keys() - required - {"refreshExpiresInMs"}:
                raise ValueError("invalid authoritative token response")
            early = 300000 if self.client == "pi" and self.provider == "anthropic" else 0
            if (type(tokens["earlyExpiryMs"]) not in (int, float) or tokens["earlyExpiryMs"] != early
                    or not valid_expiry(tokens["expiresInMs"])):
                raise ValueError("unsupported native token expiry")
            now = time.time_ns() // 1_000_000
            expiry = now + tokens["expiresInMs"] - early
            if not valid_expiry(expiry):
                raise ValueError("invalid authoritative expiry")
            original = self.credential(receipt["raw"])
            expected = dict(original)
            access, refresh, expires = ("accessToken", "refreshToken", "expiresAt") if self.client == "claude" else (
                "access", "refresh", "expires")
            expected.update({access: tokens["access"], refresh: tokens["refresh"], expires: expiry})
            refresh_expiry = None
            if "refreshExpiresInMs" in tokens:
                if self.client != "claude":
                    raise ValueError("refresh expiry is unsupported")
                lifetime = tokens["refreshExpiresInMs"]
                if not valid_expiry(lifetime):
                    raise ValueError("invalid refresh token expiry")
                refresh_expiry = now + lifetime
                if not valid_expiry(refresh_expiry):
                    raise ValueError("invalid refresh token expiry")
                expected["refreshTokenExpiresAt"] = refresh_expiry
            key = "claudeAiOauth" if self.client == "claude" else self.provider
            selected({key: expected}, self.provider, self.client)
            receipt.update(authorized=True, expected=expected, expiry=expiry, refresh_expiry=refresh_expiry,
                           issued=now)
        except BaseException:
            self.clear_receipt()
            raise

    def cancel_receipt(self, nonce):
        if self.receipt is not None and valid_digest(nonce) and hmac.compare_digest(nonce, self.receipt["nonce"]):
            self.clear_receipt()

    def inference_binding(self):
        acquired = False
        try:
            if self.receipt is not None:
                raw = self.current_receipt(self.receipt["nonce"])["raw"]
            else:
                if self.client == "pi":
                    if "primary" not in self.locks:
                        self.mkdir_lock()
                        acquired = True
                    self.owns_lock()
                # Claude's canonical file is always atomically replaced under its native storage lock.
                _, raw, _ = self.view()
            credential = self.credential(raw)
            if self.read_only:
                return {"headers": {"x-api-key": credential["key"]}}
            access = credential["accessToken" if self.client == "claude" else "access"]
            headers = {"authorization": "Bearer " + access}
            if self.provider == "openai-codex":
                headers["chatgpt-account-id"] = credential["accountId"]
            binding = {"headers": headers}
            if self.client == "claude":
                binding["scopes"] = canonical_scopes(credential)
            return binding
        finally:
            if acquired:
                self.remove_lock()

    def validate_write(self, baseline, identity, proposed):
        try:
            self.owns_all_locks()
            replacement = self.prepare(baseline, proposed)
            previous, candidate = self.credential(baseline), self.credential(proposed)
            if same(previous, candidate):
                return replacement, True
            if self.receipt is None:
                raise ValueError("authoritative refresh receipt required")
            receipt = self.current_receipt(self.receipt["nonce"])
            if not receipt["authorized"] or baseline != receipt["raw"] or identity != receipt["identity"][:2]:
                raise ValueError("refresh proposal does not match its source")
            now = time.time_ns() // 1_000_000
            elapsed = now - receipt["issued"]
            lower = min(0, elapsed) - CLOCK_SKEW_MS
            upper = max(0, elapsed) + CLOCK_SKEW_MS
            access, refresh, expires = ("accessToken", "refreshToken", "expiresAt") if self.client == "claude" else (
                "access", "refresh", "expires")
            if candidate[access] != receipt["expected"][access] or candidate[refresh] != receipt["expected"][refresh]:
                raise ValueError("unsolicited refresh tokens")
            if not receipt["expiry"] + lower <= candidate[expires] <= receipt["expiry"] + upper:
                raise ValueError("native expiry does not match receipt")
            if self.client == "claude":
                refresh_expiry = receipt["refresh_expiry"]
                if refresh_expiry is None:
                    if not same(previous.get("refreshTokenExpiresAt"), candidate.get("refreshTokenExpiresAt")):
                        raise ValueError("refresh expiry was not issued")
                elif ("refreshTokenExpiresAt" not in candidate
                      or not refresh_expiry + lower <= candidate["refreshTokenExpiresAt"] <= refresh_expiry + upper):
                    raise ValueError("refresh expiry does not match receipt")
            return replacement, False
        except BaseException:
            self.clear_receipt()
            raise

    def prepare(self, baseline, proposed):
        if self.read_only:
            raise ValueError("literal native API key is read-only")
        return validate_refresh(decode(baseline), proposed, self.provider, self.client)

    def checked_source(self, baseline, identity, flags=os.O_RDONLY):
        descriptor = self.open_source(flags)
        try:
            info = os.fstat(descriptor)
            current = self.read_all(descriptor)
            path_info = os.stat(self.filename, dir_fd=self.source_dir, follow_symlinks=False)
            if ((info.st_dev, info.st_ino) != identity or current != baseline
                    or (path_info.st_dev, path_info.st_ino) != identity):
                raise OSError(errno.ESTALE, "auth source changed")
            return descriptor
        except BaseException:
            os.close(descriptor)
            raise

    def commit(self, baseline, identity, proposed):
        replacement, unchanged = self.validate_write(baseline, identity, proposed)
        self.owns_all_locks()
        descriptor = self.checked_source(baseline, identity, os.O_RDONLY if unchanged else os.O_RDWR)
        try:
            if unchanged:
                return
            # Pi preserves the native inode; invalid data never reaches host writes.
            try:
                self.write_all(descriptor, replacement)
                os.ftruncate(descriptor, len(replacement))
                os.fsync(descriptor)
                self.clear_receipt()
            except OSError:
                self.write_all(descriptor, baseline)
                os.ftruncate(descriptor, len(baseline))
                os.fsync(descriptor)
                self.clear_receipt()
                raise
        finally:
            os.close(descriptor)

    def commit_atomic(self, baseline, identity, proposed):
        replacement, unchanged = self.validate_write(baseline, identity, proposed)
        self.owns_all_locks()
        original = self.checked_source(baseline, identity)
        if unchanged:
            os.close(original)
            return
        temporary = ".agent-safe-authfs-" + secrets.token_hex(16)
        created = False
        try:
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
            descriptor = os.open(temporary, flags, 0o600, dir_fd=self.source_dir)
            created = True
            try:
                os.fchmod(descriptor, 0o600)
                self.write_all(descriptor, replacement)
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
            checked = self.checked_source(baseline, identity)
            os.close(checked)
            self.owns_all_locks()
            os.replace(temporary, self.filename, src_dir_fd=self.source_dir, dst_dir_fd=self.source_dir)
            created = False
            os.fsync(self.source_dir)
            self.clear_receipt()
        finally:
            try:
                if created:
                    os.unlink(temporary, dir_fd=self.source_dir)
            finally:
                os.close(original)

    @staticmethod
    def write_all(descriptor, data):
        offset = 0
        while offset < len(data):
            written = os.pwrite(descriptor, data[offset:], offset)
            if written <= 0:
                raise OSError(errno.EIO, "short auth commit")
            offset += written

    def close(self):
        self.clear_receipt()
        for key in list(self.locks):
            try:
                self.remove_lock(key)
            except OSError:
                sys.stderr.write("authfs: native lock cleanup refused; outside/replaced lock retained\n")
                os.close(self.locks.pop(key)["fd"])
        if self.source_dir != self.parent:
            os.close(self.source_dir)
        os.close(self.parent)
