"""Host-only capability/peer-bound approval transport; no guest imports."""
import hmac
import json
import os
import queue
import re
import select
import socket
import stat
import struct
import sys
import threading
import uuid

MAX_FRAME = 1024 * 1024
MAX_REQUESTS = 1024
output_lock = threading.Lock()
pending_lock = threading.Lock()
pending = {}
connections = set()
stopping = threading.Event()
slots = threading.BoundedSemaphore(4)


def emit(value):
    encoded = json.dumps(value, separators=(",", ":"))
    if len(encoded.encode()) > MAX_FRAME:
        raise ValueError("Oversized host frame")
    with output_lock:
        sys.stdout.write(encoded + "\n")
        sys.stdout.flush()


def checked_parent(filename, uid):
    parent = os.path.dirname(filename)
    if os.path.realpath(parent) != parent:
        raise ValueError("Noncanonical control directory")
    info = os.lstat(parent)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o700:
        raise ValueError("Private owned control directory required")


def request_shape(value):
    if not isinstance(value, dict):
        return False
    fields = {"session", "capability", "sequence", "verb"}
    verb = value.get("verb")
    if verb in ("list", "list-grants"):
        pass
    elif verb == "preview":
        fields |= {"kind", "id"}
    elif verb == "decision":
        fields |= {"kind", "id", "preview", "duration"}
        if value.get("duration") not in ("once", "session", "directory", "deny"):
            return False
        if not isinstance(value.get("preview"), str) or not re.fullmatch(
            r"[0-9a-f]{64}", value["preview"]
        ):
            return False
    elif verb == "revoke":
        fields |= {"id", "kind"}
        if value.get("kind") != "github":
            return False
    else:
        return False
    if set(value) != fields:
        return False
    if "kind" in fields and value.get("kind") not in ("file", "github"):
        return False
    if "id" in fields and (
        not isinstance(value.get("id"), str)
        or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value["id"])
    ):
        return False
    return type(value.get("sequence")) is int


def serve(connection, config):
    identity = uuid.uuid4().hex
    pidfd = None
    authenticated = False
    try:
        pid, uid, _ = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != config["uid"]:
            raise ValueError("Peer denied")
        pidfd = os.pidfd_open(pid)
        connection.settimeout(120)
        reader = connection.makefile("rb")
        for sequence in range(MAX_REQUESTS):
            line = reader.readline(8193)
            if not line:
                break
            if len(line) > 8192 or not line.endswith(b"\n") or select.select([pidfd], [], [], 0)[0]:
                raise ValueError("Peer/frame denied")
            value = json.loads(line)
            if (
                not request_shape(value)
                or value["sequence"] != sequence
                or value["session"] != config["session"]
            ):
                raise ValueError("Binding/replay denied")
            token = value["capability"]
            if (
                not isinstance(token, str)
                or not re.fullmatch(r"[0-9a-f]{64}", token)
                or not hmac.compare_digest(token, config["capability"])
            ):
                raise ValueError("Capability denied")
            authenticated = True
            del value["capability"]
            rpc = uuid.uuid4().hex
            response = queue.Queue(maxsize=1)
            with pending_lock:
                pending[rpc] = response
            try:
                emit({
                    "event": "request", "connection": identity, "rpc": rpc,
                    "peerPID": pid, "request": value,
                })
                reply = response.get(timeout=120)
                frame = json.dumps({"sequence": sequence, **reply}, separators=(",", ":")).encode() + b"\n"
                if len(frame) > MAX_FRAME:
                    raise ValueError("Oversized response")
                connection.sendall(frame)
            finally:
                with pending_lock:
                    pending.pop(rpc, None)
    except (ValueError, OSError, queue.Empty, UnicodeError, RecursionError):
        try:
            connection.sendall(b'{"ok":false,"error":"Host approval channel denied"}\n')
        except OSError:
            pass
    finally:
        if authenticated:
            emit({"event": "disconnect", "connection": identity})
        if pidfd is not None:
            os.close(pidfd)
        with pending_lock:
            connections.discard(connection)
        connection.close()
        slots.release()


def main():
    initial = sys.stdin.buffer.readline(8193)
    if len(initial) > 8192:
        raise ValueError("Invalid supervisor setup")
    config = json.loads(initial)
    if set(config) != {"socket", "session", "capability", "uid"} or config["uid"] != os.getuid():
        raise ValueError("Invalid supervisor binding")
    if not re.fullmatch(r"[0-9a-f]{64}", config["capability"]):
        raise ValueError("Invalid supervisor capability")
    checked_parent(config["socket"], config["uid"])
    if os.path.lexists(config["socket"]):
        raise ValueError("Control socket already exists")
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    listener.bind(config["socket"])
    os.chmod(config["socket"], 0o600)
    listener.listen(4)

    def accept():
        while not stopping.is_set():
            try:
                connection, _ = listener.accept()
            except OSError:
                return
            if not slots.acquire(blocking=False):
                connection.close()
                continue
            with pending_lock:
                connections.add(connection)
            threading.Thread(target=serve, args=(connection, config), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    emit({"event": "ready"})
    try:
        while True:
            line = sys.stdin.buffer.readline(MAX_FRAME + 1)
            if not line:
                break
            if len(line) > MAX_FRAME:
                raise ValueError("Oversized supervisor response")
            value = json.loads(line)
            if set(value) != {"rpc", "response"}:
                raise ValueError("Invalid supervisor response")
            with pending_lock:
                response = pending.get(value["rpc"])
            if response is not None:
                response.put_nowait(value["response"])
    finally:
        stopping.set()
        listener.shutdown(socket.SHUT_RDWR)
        listener.close()
        with pending_lock:
            for connection in connections:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
        registry = os.path.join(os.path.dirname(config["socket"]), "registry.json")
        for filename in (config["socket"], registry):
            try:
                os.unlink(filename)
            except FileNotFoundError:
                pass
        os.rmdir(os.path.dirname(config["socket"]))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, UnicodeError, queue.Full):
        sys.stderr.write("Host approval socket service failed closed\n")
        sys.exit(1)
