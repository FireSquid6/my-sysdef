"""Host-only descriptor worker. Never mount its pipes or host socket in a sandbox."""

import array
import json
import os
import select
import secrets
import socket
import stat
import struct
import sys
import time


class Pins:
    def __init__(self):
        self.pins = {}
        self.serial = 0

    def close(self, token):
        for fd in self.pins.pop(token, ("", []))[1]:
            os.close(fd)

    def pin(self, target, recursive):
        if not target.startswith("/") or os.path.normpath(target) != target:
            raise ValueError("noncanonical")
        descriptors = [os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)]
        try:
            components = target.strip("/").split("/")
            for index, name in enumerate(components):
                flags = os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC
                if index < len(components) - 1:
                    flags |= os.O_DIRECTORY
                descriptor = os.open(name, flags, dir_fd=descriptors[-1])
                descriptors.append(descriptor)
                if stat.S_ISLNK(os.fstat(descriptor).st_mode):
                    raise ValueError("symlink")
            info = os.fstat(descriptors[-1])
            if not (
                stat.S_ISDIR(info.st_mode) if recursive else stat.S_ISREG(info.st_mode)
            ):
                raise ValueError("type")
            self.serial += 1
            token = str(self.serial)
            self.pins[token] = (target, descriptors)
            return {
                "token": token,
                "path": target,
                "kind": "directory" if recursive else "file",
            }
        except BaseException:
            for descriptor in descriptors:
                os.close(descriptor)
            raise

    def verify(self, token):
        target, descriptors = self.pins[token]
        # Rewalk the ORIGINAL names from held parents, never /proc's renamed path.
        components = target.strip("/").split("/")
        if len(components) != len(descriptors) - 1:
            raise ValueError("changed")
        for index, name in enumerate(components):
            current = os.stat(name, dir_fd=descriptors[index], follow_symlinks=False)
            pinned = os.fstat(descriptors[index + 1])
            if (current.st_dev, current.st_ino, current.st_mode) != (
                pinned.st_dev,
                pinned.st_ino,
                pinned.st_mode,
            ):
                raise ValueError("changed")
        return descriptors[-1]

    def read(self, token):
        descriptor = self.verify(token)
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_size > 1048576:
            raise ValueError("type/size")
        # This opens the pinned object, not the mutable requested pathname.
        reader = os.open(
            "/proc/self/fd/" + str(descriptor),
            os.O_RDONLY | os.O_CLOEXEC | os.O_NONBLOCK,
        )
        try:
            chunks = []
            size = 0
            while size <= 1048576:
                chunk = os.read(reader, min(65536, 1048577 - size))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
            after = os.fstat(reader)
            if size > 1048576 or (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (
                after.st_size,
                after.st_mtime_ns,
                after.st_ctime_ns,
            ):
                raise ValueError("changed/size")
            content = b"".join(chunks).decode("utf-8", errors="strict")
            if (
                any(ord(char) < 32 and char not in "\n\r\t" for char in content)
                or "\x7f" in content
            ):
                raise ValueError("binary")
            self.verify(token)
            return content
        finally:
            os.close(reader)
            self.close(token)

    def transfer(self, token, connection):
        """SCM_RIGHTS transfers the held object, never a pathname reopen."""
        descriptor = self.verify(token)
        connection.sendmsg(
            [b"F"],
            [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [descriptor]))],
        )


class HostPeer:
    """Construct at trusted host launch, NOT from any client-supplied PID/argv."""

    def __init__(self, pid, uid):
        self.pid = pid
        self.uid = uid
        self.pidfd = os.pidfd_open(pid)

    def close(self):
        os.close(self.pidfd)

    def verify(self, connection):
        poller = select.poll()
        poller.register(self.pidfd, select.POLLIN)
        pid, uid, _gid = struct.unpack(
            "3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
        if poller.poll(0) or uid != self.uid or pid != self.pid:
            raise PermissionError("host peer")

    def decision(self, connection, session, request_id):
        self.verify(connection)
        deadline = time.monotonic() + 5
        payload = bytearray()
        while len(payload) <= 4096:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("host decision expired")
            connection.settimeout(remaining)
            chunk = connection.recv(1)
            if not chunk:
                raise PermissionError("closed channel")
            if chunk == b"\n":
                break
            payload.extend(chunk)
        if len(payload) > 4096:
            raise PermissionError("oversized decision")
        message = json.loads(payload)
        if (
            set(message) != {"session", "id", "approve"}
            or message["session"] != session
            or message["id"] != request_id
            or type(message["approve"]) is not bool
        ):
            raise PermissionError("decision binding")
        return message["approve"]


def host_listener(directory, name="approvals.sock", kind=socket.SOCK_STREAM):
    """Use a host-only directory outside ALL sandbox grants and mount namespaces."""
    if "/" in name or name in ("", ".", ".."):
        raise ValueError("socket name")
    pins = Pins()
    token = pins.pin(directory, True)["token"]
    descriptor = pins.verify(token)
    listener = socket.socket(socket.AF_UNIX, kind | socket.SOCK_CLOEXEC)
    try:
        info = os.fstat(descriptor)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise PermissionError("private host directory required")
        listener.bind("/proc/self/fd/" + str(descriptor) + "/" + name)
        os.chmod(name, 0o600, dir_fd=descriptor)
        listener.listen(4)
        return listener
    except BaseException:
        listener.close()
        raise
    finally:
        pins.close(token)


def send_bootstrap(
    pins, directory, worker_pid, session, ticket, grants, ready=lambda: None
):
    if not 0 < len(grants) <= 128 or len(ticket) != 64:
        raise ValueError("bootstrap bounds")
    peer = HostPeer(worker_pid, os.getuid())
    directory_pins = Pins()
    directory_token = directory_pins.pin(directory, True)["token"]
    descriptor = directory_pins.verify(directory_token)
    listener = None
    try:
        listener = host_listener(directory, kind=socket.SOCK_SEQPACKET)
        listener.settimeout(5)
        ready()
        connection, _address = listener.accept()
        with connection:
            peer.verify(connection)
            connection.settimeout(5)
            packet, ancillary, flags, _address = connection.recvmsg(4096)
            if ancillary or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
                raise PermissionError("bootstrap frame")
            message = json.loads(packet)
            if (
                set(message) != {"session", "token"}
                or message["session"] != session
                or not isinstance(message["token"], str)
                or not secrets.compare_digest(message["token"], ticket)
            ):
                raise PermissionError("bootstrap binding")
            held = []
            for grant in grants:
                target, _descriptors = pins.pins[grant["token"]]
                if target != grant["path"] or grant["mode"] not in ("ro", "rw"):
                    raise ValueError("grant binding")
                held.append(pins.verify(grant["token"]))
            connection.send(
                json.dumps({"session": session, "count": len(grants)}).encode()
            )
            for grant, held_descriptor in zip(grants, held):
                pins.verify(grant["token"])
                metadata = {key: grant[key] for key in ("path", "mode", "recursive")}
                connection.sendmsg(
                    [json.dumps(metadata).encode()],
                    [
                        (
                            socket.SOL_SOCKET,
                            socket.SCM_RIGHTS,
                            array.array("i", [held_descriptor]),
                        )
                    ],
                )
        return True
    finally:
        if listener is not None:
            listener.close()
            os.unlink("approvals.sock", dir_fd=descriptor)
        directory_pins.close(directory_token)
        peer.close()


def main():
    pins = Pins()
    for line in sys.stdin:
        if len(line) > 16384:
            break
        try:
            message = json.loads(line)
            operation = message["op"]
            if operation == "pin":
                result = pins.pin(message["path"], message["recursive"])
            elif operation == "verify":
                pins.verify(message["token"])
                result = True
            elif operation == "read":
                result = pins.read(message["token"])
            elif operation == "bootstrap":
                result = send_bootstrap(
                    pins,
                    message["directory"],
                    message["workerPid"],
                    message["session"],
                    message["ticket"],
                    message["grants"],
                    ready=lambda: print(
                        json.dumps({"event": "bootstrap-ready"}), flush=True
                    ),
                )
            elif operation == "close":
                pins.close(message["token"])
                result = True
            else:
                raise ValueError("operation")
            print(json.dumps({"ok": True, "result": result}), flush=True)
        except Exception:
            # Deliberately no pathname, existence, type or exception details on wire.
            print(json.dumps({"ok": False}), flush=True)
    for token in list(pins.pins):
        pins.close(token)


if __name__ == "__main__":
    main()
