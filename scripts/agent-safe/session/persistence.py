"""Read exact native tool results from pinned fixture/session data, never recent-file discovery."""

import json
import ctypes
import select
import os
from pathlib import Path
import sqlite3
import resource
import stat
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "linux"))
from isolation import pin

LIMIT = 64 * 1024 * 1024
STATUSES = {"approved-one-time-read", "approved-session-grant-pending-restart"}


class SnapshotChanged(ValueError):
    pass


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


def decode_json(value):
    return json.loads(value, object_pairs_hook=unique_fields)


def read_pinned(filename, parent=None):
    held = (
        pin(str(filename))
        if parent is None
        else os.open(
            str(filename), os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent
        )
    )
    descriptor = None
    try:
        info = os.fstat(held)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_nlink != 1
        ):
            raise ValueError("native data must be an owned regular file")
        descriptor = os.open(f"/proc/self/fd/{held}", os.O_RDONLY | os.O_CLOEXEC)
        chunks = []
        length = 0
        while True:
            chunk = os.read(descriptor, min(65536, LIMIT + 1 - length))
            if not chunk:
                break
            chunks.append(chunk)
            length += len(chunk)
            if length > LIMIT:
                raise ValueError("native persistence scan limit")
        after = os.fstat(held)
        if (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            raise SnapshotChanged("native data changed during snapshot")
        return b"".join(chunks)
    finally:
        if descriptor is not None:
            os.close(descriptor)
        os.close(held)


def output_matches(content, request_id, status):
    if isinstance(content, str):
        texts = [content]
    elif isinstance(content, list):
        texts = [
            part["text"]
            for part in content
            if isinstance(part, dict)
            and part.get("type") == "text"
            and isinstance(part.get("text"), str)
        ]
    else:
        return False
    for text in texts:
        for line in text.splitlines():
            try:
                result = decode_json(line)
            except (json.JSONDecodeError, ValueError):
                continue
            if (
                isinstance(result, dict)
                and result.get("id") == request_id
                and result.get("status") == status
            ):
                return True
    return False


def stored_tools(database, session_id, call_id):
    rows = database.execute(
        "SELECT data FROM session_part WHERE session_id=? AND call_id=? AND type='tool'",
        [session_id, call_id],
    )
    for row in rows:
        yield decode_json(row[0])
    # This release normally stores parts inline; the split table is only populated for migrated rows.
    messages = database.execute(
        "SELECT data FROM session_message WHERE session_id=? AND type='assistant'",
        [session_id],
    )
    for row in messages:
        message = decode_json(row[0])
        for part in message.get("content", []):
            yield part


def verify(options):
    association = options["association"]
    data = Path(options["state"]) / "data"
    request_id, call_id, status = (
        options["requestID"],
        options["toolCallID"],
        options["status"],
    )
    if status not in STATUSES or not all(
        isinstance(value, str) and 0 < len(value) <= 256
        for value in [request_id, call_id]
    ):
        raise ValueError("invalid expected result")
    client = association["client"]
    if client in ["pi", "claude"]:
        if client == "pi":
            filename = data / "pi" / (association["wrapperID"] + ".jsonl")
        else:
            import re

            project = re.sub("[^a-zA-Z0-9]", "-", association["cwd"])
            filename = (
                data
                / "claude/projects"
                / project
                / (association["nativeID"] + ".jsonl")
            )
        payload = read_pinned(filename)
        if not payload.endswith(b"\n"):
            payload = payload[: payload.rfind(b"\n") + 1]
        records = [
            decode_json(line) for line in payload.decode("utf-8").splitlines() if line
        ]
        if client == "pi":
            header = records[0]
            if (
                header.get("type") != "session"
                or header.get("version") != 3
                or header.get("id") != association["nativeConversationID"]
                or header.get("cwd") != association["cwd"]
            ):
                raise ValueError("native identity mismatch")
            for record in records:
                message = record.get("message", {})
                native_call_id = message.get("toolCallId")
                # Pi 1.10 stores Responses call_id|item_id; its wire replay uses call_id.
                if association.get("provider") == "openai-codex" and isinstance(
                    native_call_id, str
                ):
                    native_call_id = native_call_id.split("|", 1)[0]
                if (
                    record.get("type") == "message"
                    and message.get("role") == "toolResult"
                    and native_call_id == call_id
                    and message.get("toolName") == "bash"
                    and not message.get("isError")
                ):
                    if output_matches(message.get("content"), request_id, status):
                        return True
        else:
            for record in records:
                if (
                    record.get("type") != "user"
                    or record.get("sessionId") != association["nativeConversationID"]
                    or record.get("cwd") != association["cwd"]
                ):
                    continue
                content = record.get("message", {}).get("content", [])
                if not isinstance(content, list):
                    continue
                for block in content:
                    if (
                        isinstance(block, dict)
                        and block.get("type") == "tool_result"
                        and block.get("tool_use_id") == call_id
                        and not block.get("is_error")
                    ):
                        if output_matches(block.get("content"), request_id, status):
                            return True
        return False
    if client != "opencode":
        raise ValueError("unsupported native client")
    # SQLite never opens guest-controlled names: copy pinned DB/WAL into private host scratch.
    with tempfile.TemporaryDirectory(
        prefix="persistence-", dir=options["state"]
    ) as scratch:
        source = data / "data/opencode/opencode.db"
        target = Path(scratch) / "native.db"
        parent = pin(str(source.parent))
        try:
            target.write_bytes(read_pinned(source.name, parent))
            try:
                wal = read_pinned(source.name + "-wal", parent)
            except FileNotFoundError:
                wal = None
            if wal is not None:
                Path(str(target) + "-wal").write_bytes(wal)
        finally:
            os.close(parent)
        with sqlite3.connect(f"file:{target}?mode=ro", uri=True, timeout=0) as database:
            database.execute("PRAGMA trusted_schema=OFF")
            database.execute("PRAGMA query_only=ON")
            row = database.execute(
                "SELECT directory FROM session_v2 WHERE id=?", [association["nativeID"]]
            ).fetchone()
            if row != (association["cwd"],):
                raise ValueError("native identity mismatch")
            for part in stored_tools(database, association["nativeID"], call_id):
                state = part.get("state", {})
                if (
                    part.get("type") == "tool"
                    and part.get("id") == call_id
                    and part.get("name") == "shell"
                    and state.get("status") == "completed"
                ):
                    if output_matches(state.get("content"), request_id, status):
                        return True
        return False


def wait_for_persistence(options):
    association = options["association"]
    data = Path(options["state"]) / "data"
    if association["client"] == "pi":
        directory = data / "pi"
    elif association["client"] == "claude":
        import re

        directory = (
            data / "claude/projects" / re.sub("[^a-zA-Z0-9]", "-", association["cwd"])
        )
    else:
        directory = data / "data/opencode"
    parent = pin(str(directory))
    libc = ctypes.CDLL(None, use_errno=True)
    descriptor = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if descriptor < 0:
        os.close(parent)
        raise OSError("native persistence watch unavailable")
    try:
        mask = 0x2 | 0x8 | 0x80 | 0x100 | 0x400 | 0x800
        if (
            libc.inotify_add_watch(
                descriptor, os.fsencode(f"/proc/self/fd/{parent}"), mask
            )
            < 0
        ):
            raise OSError("native persistence watch unavailable")
        while True:
            try:
                if verify(options):
                    return True
            except SnapshotChanged:
                pass
            select.select([descriptor], [], [])
            os.read(descriptor, 65536)
    finally:
        os.close(descriptor)
        os.close(parent)


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024, 256 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_CPU, (5, 5))
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    try:
        options = decode_json(sys.stdin.buffer.read(65537))
        persisted = (
            wait_for_persistence(options) if options.get("wait") else verify(options)
        )
        print(json.dumps({"persisted": persisted}))
    except Exception:
        print(json.dumps({"error": "Native persistence verification failed"}))
        sys.exit(1)
