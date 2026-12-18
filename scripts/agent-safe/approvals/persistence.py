"""Fixture-testable trusted TOML writer. Invoke ONLY after an explicit host decision."""

import copy
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import secrets
import stat
import sys

import tomlkit

spec = importlib.util.spec_from_file_location(
    "approval_pins", os.path.join(os.path.dirname(__file__), "pins.py")
)
pins_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pins_module)
CAPABILITIES = {
    "read",
    "workspace_branch_push",
    "issues",
    "pull_requests",
    "actions_view",
}


def canonical(value, home):
    if value.startswith("~/"):
        value = os.path.join(home, value[2:])
    if not os.path.isabs(value):
        raise ValueError("absolute root required")
    return os.path.realpath(value)


def grant_id(root, repository, capability):
    return hashlib.sha256(
        (root + "\0" + repository.lower() + "\0" + capability).encode()
    ).hexdigest()


def fingerprint(descriptor):
    info = os.fstat(descriptor)
    reader = os.open("/proc/self/fd/" + str(descriptor), os.O_RDONLY | os.O_CLOEXEC)
    try:
        content = bytearray()
        while len(content) <= 1048576:
            chunk = os.read(reader, 65536)
            if not chunk:
                break
            content.extend(chunk)
        if len(content) > 1048576:
            raise ValueError("config size")
        after = os.fstat(reader)
        before_identity = (
            info.st_dev,
            info.st_ino,
            info.st_size,
            info.st_mtime_ns,
            info.st_ctime_ns,
        )
        after_identity = (
            after.st_dev,
            after.st_ino,
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        )
        if before_identity != after_identity:
            raise ValueError("config changed")
        return {
            "identity": [str(value) for value in before_identity],
            "sha256": hashlib.sha256(content).hexdigest(),
        }, content.decode("utf-8")
    finally:
        os.close(reader)


def scope_for(document, root, home, project):
    matches = []
    seen = set()
    for key, settings in document.get("projects", {}).items():
        for declared in settings.get("roots", []):
            resolved = canonical(declared, home)
            if resolved in seen:
                raise ValueError("ambiguous roots")
            seen.add(resolved)
            if root == resolved or root.startswith(resolved + "/"):
                matches.append((len(resolved), key))
    selected = max(matches)[1] if matches else None
    if selected != project:
        raise ValueError("matched project drift")
    if selected is None:
        return document.setdefault("github", tomlkit.table()), "github.directory_grants"
    settings = document["projects"][selected]
    table = settings.setdefault("github", tomlkit.table())
    if "directory_grants" not in table:
        # Materialize exactly the current inherited snapshot, not a later config read.
        inherited = document.get("github", {}).get("directory_grants", [])
        table["directory_grants"] = (
            copy.deepcopy(inherited)
            if hasattr(inherited, "unwrap")
            else tomlkit.array()
        )
    return table, "projects." + selected + ".github.directory_grants"


def validate_grants(entries, home):
    seen = set()
    for entry in entries:
        if set(entry) != {"root", "repository", "capabilities"}:
            raise ValueError("grant schema")
        root = canonical(entry["root"], home)
        repository = entry["repository"]
        capabilities = entry["capabilities"]
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            raise ValueError("repository")
        if (
            not capabilities
            or len(set(capabilities)) != len(capabilities)
            or not set(capabilities) <= CAPABILITIES
        ):
            raise ValueError("capabilities")
        identity = (root, repository.lower())
        if identity in seen:
            raise ValueError("duplicate grants")
        seen.add(identity)


def transaction(message):
    home = message["home"]
    target = os.path.join(home, ".config/agent-safe/config.toml")
    if message["configPath"] != target:
        raise ValueError("sole trusted config path required")
    pins = pins_module.Pins()
    lock = None
    temporary = None
    parent = None
    try:
        for index, directory in enumerate(
            [home, os.path.join(home, ".config"), os.path.dirname(target)]
        ):
            token = pins.pin(directory, True)["token"]
            descriptor = pins.verify(token)
            info = os.fstat(descriptor)
            if (
                info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) & 0o022
                or (index == 2 and stat.S_IMODE(info.st_mode) != 0o700)
            ):
                raise PermissionError("unsafe config parents")
            parent = descriptor
        root_token = pins.pin(message["root"], True)["token"]
        pins.verify(root_token)
        lock = os.open(
            "approvals.lock",
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC,
            0o600,
            dir_fd=parent,
        )
        lock_info = os.fstat(lock)
        if (
            not stat.S_ISREG(lock_info.st_mode)
            or lock_info.st_uid != os.getuid()
            or stat.S_IMODE(lock_info.st_mode) != 0o600
            or lock_info.st_nlink != 1
        ):
            raise PermissionError("unsafe lock")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        token = pins.pin(target, False)["token"]
        descriptor = pins.verify(token)
        info = os.fstat(descriptor)
        if (
            info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_nlink != 1
        ):
            raise PermissionError("unsafe config")
        config_identity, content = fingerprint(descriptor)
        parents = []
        for held_target, descriptors in pins.pins.values():
            chain = [
                [str(os.fstat(held).st_dev), str(os.fstat(held).st_ino)]
                for held in descriptors
            ]
            parents.append({"path": held_target, "chain": chain})
        expected = {**config_identity, "parents": parents}
        document = tomlkit.parse(content)
        scope, label = scope_for(document, message["root"], home, message["project"])
        entries = scope.setdefault("directory_grants", tomlkit.array())
        validate_grants(entries, home)
        if message["op"] == "preview":
            return {"fingerprint": expected, "scope": label}
        if message["preview"] != {"fingerprint": expected, "scope": label}:
            raise ValueError("config preview drift")
        if message["op"] == "commit":
            grant = message["grant"]
            if (
                set(grant) != {"root", "repository", "capability"}
                or grant["root"] != message["root"]
                or grant["capability"] not in CAPABILITIES
            ):
                raise ValueError("exact grant required")
            validate_grants(
                [
                    {
                        "root": grant["root"],
                        "repository": grant["repository"],
                        "capabilities": [grant["capability"]],
                    }
                ],
                home,
            )
            found = next(
                (
                    entry
                    for entry in entries
                    if canonical(entry["root"], home) == grant["root"]
                    and entry["repository"].lower() == grant["repository"].lower()
                ),
                None,
            )
            if found is None:
                entry = (
                    tomlkit.table()
                    if isinstance(entries, tomlkit.items.AoT)
                    else tomlkit.inline_table()
                )
                entry.update(
                    {
                        "root": grant["root"],
                        "repository": grant["repository"],
                        "capabilities": [grant["capability"]],
                    }
                )
                entries.append(entry)
            elif grant["capability"] not in found["capabilities"]:
                found["capabilities"].append(grant["capability"])
        elif message["op"] == "revoke":
            removed = False
            for index in range(len(entries) - 1, -1, -1):
                entry = entries[index]
                for capability in list(entry["capabilities"]):
                    if (
                        grant_id(
                            canonical(entry["root"], home),
                            entry["repository"],
                            capability,
                        )
                        == message["id"]
                    ):
                        entry["capabilities"].remove(capability)
                        removed = True
                if not entry["capabilities"]:
                    del entries[index]
            if not removed:
                raise ValueError("grant not found")
        else:
            raise ValueError("operation")
        encoded = tomlkit.dumps(document).encode("utf-8")
        if len(encoded) > 1048576:
            raise ValueError("config size")
        temporary = ".approval-" + secrets.token_hex(16)
        writer = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC,
            0o600,
            dir_fd=parent,
        )
        try:
            view = memoryview(encoded)
            while view:
                count = os.write(writer, view)
                if count == 0:
                    raise OSError("short config write")
                view = view[count:]
            os.fsync(writer)
        finally:
            os.close(writer)
        for held in list(pins.pins):
            pins.verify(held)
        if fingerprint(descriptor)[0] != config_identity:
            raise ValueError("config drift")
        os.rename(temporary, "config.toml", src_dir_fd=parent, dst_dir_fd=parent)
        temporary = None
        syncer = os.open(
            ".", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=parent
        )
        try:
            os.fsync(syncer)
        finally:
            os.close(syncer)
        return True
    finally:
        if temporary is not None:
            os.unlink(temporary, dir_fd=parent)
        if lock is not None:
            os.close(lock)
        for token in list(pins.pins):
            pins.close(token)


def main():
    try:
        content = sys.stdin.buffer.read(65537)
        if len(content) > 65536:
            raise ValueError("message size")
        result = transaction(json.loads(content))
        print(json.dumps({"ok": True, "result": result}))
    except Exception:
        print('{"ok":false}')
        sys.exit(1)


if __name__ == "__main__":
    main()
