"""Narrow native auth filesystems; all host names are fixed in Store."""
import errno
import functools
import os
import resource
import re
import signal
import stat
import sys

import pyfuse3
import trio

sys.path.insert(0, os.path.dirname(__file__))
from store import MAX_BYTES, Store, decode, encode

MAX_HANDLES = 16


def filesystem_errors(method):
    @functools.wraps(method)
    async def checked(*args, **kwargs):
        try:
            return await method(*args, **kwargs)
        except pyfuse3.FUSEError as error:
            if error.errno in (errno.EACCES, errno.EPERM, errno.EFBIG):
                args[0].report_violation(method.__name__, error.errno, args[1:])
            raise
        except OSError as error:
            if error.errno in (errno.EACCES, errno.EPERM, errno.EFBIG, errno.ESTALE):
                args[0].report_violation(method.__name__, error.errno, args[1:])
            raise pyfuse3.FUSEError(error.errno or errno.EIO) from None
        except (ValueError, UnicodeError, RecursionError):
            args[0].report_violation(method.__name__, errno.EACCES, args[1:])
            raise pyfuse3.FUSEError(errno.EACCES) from None
    return checked


class AuthView(pyfuse3.Operations):
    enable_writeback_cache = False

    def __init__(self, store):
        super().__init__()
        self.store = store
        self.handles = {}
        self.next_handle = 1
        self.truncations = set()
        self.writer = None
        self.violation_reported = False

    def report_violation(self, operation, error, arguments):
        if not self.violation_reported:
            self.violation_reported = True
            metadata = ""
            if operation == "setattr" and len(arguments) >= 4:
                inode, attr, fields, handle = arguments[:4]
                changed = [name for name in ("mode", "uid", "gid", "size", "atime", "mtime")
                           if getattr(fields, "update_" + name)]
                metadata = (f" inode={inode} fields={','.join(changed)} mode={stat.S_IMODE(attr.st_mode):o}"
                            f" size={attr.st_size} handle={handle is not None}")
            sys.stderr.write(f"authfs: rejected native operation {operation} (errno {error}){metadata}\n")
            print("AUTHFS_VIOLATION", flush=True)

    def init(self):
        readiness = {"type": "ready", "schema": 2, "client": self.store.client, "provider": self.store.provider,
                     "authType": "api_key" if self.store.read_only else "oauth", "receiptBound": True, "inferenceBound": True}
        sys.stdout.buffer.write(encode(readiness) + b"\n")
        sys.stdout.buffer.flush()

    async def statfs(self, ctx):
        info = pyfuse3.StatvfsData()
        info.f_bsize = info.f_frsize = 4096
        info.f_blocks = info.f_bfree = info.f_bavail = MAX_BYTES // 4096
        info.f_files = 3
        info.f_ffree = info.f_favail = 0
        info.f_namemax = 255
        return info

    @filesystem_errors
    async def lookup(self, parent_inode, name, ctx=None):
        if parent_inode != 1 or name not in (b"auth.json", b"auth.json.lock"):
            raise pyfuse3.FUSEError(errno.ENOENT)
        return await self.getattr(2 if name == b"auth.json" else 3)

    @filesystem_errors
    async def getattr(self, inode, ctx=None):
        attr = pyfuse3.EntryAttributes()
        attr.st_ino = inode
        attr.st_uid = os.getuid()
        attr.st_gid = os.getgid()
        attr.st_nlink = 1
        attr.entry_timeout = attr.attr_timeout = 0
        attr.st_atime_ns = attr.st_mtime_ns = attr.st_ctime_ns = 0
        attr.st_size = 0

        if inode == 1:
            attr.st_mode = stat.S_IFDIR | 0o700
        elif inode == 2:
            view, _, info = self.store.view()
            attr.st_mode = stat.S_IFREG | 0o600
            attr.st_size = len(view)
            attr.st_atime_ns, attr.st_mtime_ns, attr.st_ctime_ns = info.st_atime_ns, info.st_mtime_ns, info.st_ctime_ns
        elif inode == 3:
            info = self.store.lock_info()
            attr.st_mode = stat.S_IFDIR | 0o700
            attr.st_atime_ns, attr.st_mtime_ns, attr.st_ctime_ns = info.st_atime_ns, info.st_mtime_ns, info.st_ctime_ns
        else:
            raise pyfuse3.FUSEError(errno.ENOENT)
        return attr

    @filesystem_errors
    async def opendir(self, inode, ctx):
        if inode not in (1, 3):
            raise pyfuse3.FUSEError(errno.ENOTDIR)
        if inode == 3:
            self.store.lock_info()
        return inode

    @filesystem_errors
    async def readdir(self, fh, start_id, token):
        if fh == 3:
            return
        for index, name in enumerate((b"auth.json", b"auth.json.lock"), 1):
            if index <= start_id:
                continue
            try:
                attr = await self.getattr(index + 1)
            except pyfuse3.FUSEError as error:
                if error.errno == errno.ENOENT:
                    continue
                raise
            if not pyfuse3.readdir_reply(token, name, attr, index):
                break

    @filesystem_errors
    async def mkdir(self, parent_inode, name, mode, ctx):
        if parent_inode != 1 or name != b"auth.json.lock":
            raise pyfuse3.FUSEError(errno.EACCES)
        self.store.mkdir_lock()
        return await self.getattr(3)

    @filesystem_errors
    async def rmdir(self, parent_inode, name, ctx):
        if parent_inode != 1 or name != b"auth.json.lock":
            raise pyfuse3.FUSEError(errno.EACCES)
        self.store.remove_lock()

    @filesystem_errors
    async def setattr(self, inode, attr, fields, fh, ctx):
        if fields.update_mode or fields.update_uid or fields.update_gid:
            raise pyfuse3.FUSEError(errno.EACCES)
        if inode == 2 and self.store.read_only:
            raise pyfuse3.FUSEError(errno.EACCES)
        private_size = None
        if inode == 3 and not fields.update_size:
            info = self.store.owns_lock()
            self.store.touch_lock(attr.st_atime_ns if fields.update_atime else info.st_atime_ns,
                                  attr.st_mtime_ns if fields.update_mtime else info.st_mtime_ns)
        elif inode == 2 and fields.update_size and not (fields.update_atime or fields.update_mtime):
            self.store.owns_lock()
            if not 0 <= attr.st_size <= MAX_BYTES:
                raise pyfuse3.FUSEError(errno.EFBIG)
            if fh is not None:
                handle = self.handles[fh]
                if not handle["writable"] or handle["committed"] or handle["failed"]:
                    raise pyfuse3.FUSEError(errno.EACCES)
                del handle["data"][attr.st_size:]
                handle["data"].extend(b"\x00" * (attr.st_size - len(handle["data"])))
                handle["dirty"] = True
                private_size = len(handle["data"])
            else:
                if attr.st_size != 0:
                    raise pyfuse3.FUSEError(errno.EACCES)
                if self.writer is not None or len(self.truncations) >= MAX_HANDLES:
                    raise pyfuse3.FUSEError(errno.EBUSY)
                self.truncations.add(ctx.pid)
        else:
            raise pyfuse3.FUSEError(errno.EACCES)
        result = await self.getattr(inode)
        if private_size is not None:
            result.st_size = private_size
        return result

    @filesystem_errors
    async def open(self, inode, flags, ctx):
        if inode != 2 or len(self.handles) >= MAX_HANDLES:
            raise pyfuse3.FUSEError(errno.EMFILE)
        if flags & (os.O_APPEND | os.O_PATH):
            raise pyfuse3.FUSEError(errno.EACCES)
        writable = flags & os.O_ACCMODE != os.O_RDONLY
        if writable:
            if self.store.read_only:
                raise pyfuse3.FUSEError(errno.EACCES)
            self.store.owns_lock()
            if self.writer is not None:
                raise pyfuse3.FUSEError(errno.EBUSY)
        view, baseline, info = self.store.view()
        truncate = ctx.pid in self.truncations or flags & os.O_TRUNC
        self.truncations.discard(ctx.pid)
        handle_id = self.next_handle
        self.next_handle += 1
        self.handles[handle_id] = {
            "data": bytearray() if writable and truncate else bytearray(view),
            "baseline": baseline, "identity": (info.st_dev, info.st_ino), "writable": writable,
            "committed": False, "failed": False, "dirty": bool(writable and truncate),
        }
        if writable:
            self.writer = handle_id
        return pyfuse3.FileInfo(fh=handle_id, direct_io=True, keep_cache=False)

    async def read(self, fh, off, size):
        return bytes(self.handles[fh]["data"][off:off + min(size, MAX_BYTES)])

    @filesystem_errors
    async def write(self, fh, off, buf):
        handle = self.handles[fh]
        if not handle["writable"] or handle["failed"] or handle["committed"]:
            raise pyfuse3.FUSEError(errno.EACCES)
        if off < 0 or off > len(handle["data"]) or off + len(buf) > MAX_BYTES:
            handle["failed"] = True
            raise pyfuse3.FUSEError(errno.EFBIG)
        handle["data"][off:off + len(buf)] = buf
        handle["dirty"] = True
        return len(buf)

    @filesystem_errors
    async def flush(self, fh):
        handle = self.handles[fh]
        if handle["failed"]:
            raise pyfuse3.FUSEError(errno.EACCES)
        if not handle["dirty"] or handle["committed"]:
            return
        try:
            self.store.commit(handle["baseline"], handle["identity"], bytes(handle["data"]))
            handle["committed"] = True
        except BaseException:
            handle["failed"] = True
            raise

    async def fsync(self, fh, datasync):
        await self.flush(fh)

    async def release(self, fh):
        # RELEASE cannot report close errors. Only synchronous FLUSH/FSYNC commits.
        self.handles.pop(fh, None)
        if self.writer == fh:
            self.writer = None


class ClaudeView(AuthView):
    lock_locations = {(4, b".oauth_refresh.lock"): "primary", (1, b"credentials.lock"): "legacy",
                      (4, b".storage-write.lock"): "storage"}
    lock_inodes = {3: "primary", 5: "legacy", 6: "storage"}

    def __init__(self, store):
        super().__init__(store)
        self.file_inode = 2
        self.next_inode = 16
        self.temporaries = {}
        self.temporary_inodes = {}

    @filesystem_errors
    async def lookup(self, parent_inode, name, ctx=None):
        entries = {(1, b"credentials"): 4, (1, b"credentials.lock"): 5,
                   (4, b".credentials.json"): self.file_inode, (4, b".oauth_refresh.lock"): 3,
                   (4, b".storage-write.lock"): 6}
        inode = entries.get((parent_inode, name))
        if inode is None and parent_inode == 4 and name in self.temporaries:
            inode = self.temporaries[name]["inode"]
        if inode is None:
            raise pyfuse3.FUSEError(errno.ENOENT)
        return await self.getattr(inode)

    @filesystem_errors
    async def getattr(self, inode, ctx=None):
        if inode == self.file_inode:
            attr = await super().getattr(2, ctx)
        elif inode in (1, 3):
            return await super().getattr(inode, ctx)
        elif inode in (4, 5, 6):
            attr = await super().getattr(1, ctx)
            if inode in (5, 6):
                info = self.store.lock_info(self.lock_inodes[inode])
                attr.st_atime_ns, attr.st_mtime_ns = info.st_atime_ns, info.st_mtime_ns
                attr.st_ctime_ns = info.st_ctime_ns
        elif inode in self.temporary_inodes:
            attr = await super().getattr(1, ctx)
            attr.st_mode = stat.S_IFREG | 0o600
            attr.st_size = len(self.temporary_inodes[inode]["data"])
        else:
            raise pyfuse3.FUSEError(errno.ENOENT)
        attr.st_ino = inode
        return attr

    @filesystem_errors
    async def opendir(self, inode, ctx):
        if inode not in (1, 3, 4, 5, 6):
            raise pyfuse3.FUSEError(errno.ENOTDIR)
        if inode in self.lock_inodes:
            self.store.lock_info(self.lock_inodes[inode])
        return inode

    @filesystem_errors
    async def readdir(self, fh, start_id, token):
        if fh in self.lock_inodes:
            return
        entries = [(b"credentials", 4), (b"credentials.lock", 5)] if fh == 1 else [
            (b".credentials.json", self.file_inode), (b".oauth_refresh.lock", 3), (b".storage-write.lock", 6),
            *((name, entry["inode"]) for name, entry in self.temporaries.items()),
        ]
        for index, (name, inode) in enumerate(entries, 1):
            if index <= start_id:
                continue
            try:
                attr = await self.getattr(inode)
            except pyfuse3.FUSEError as error:
                if error.errno == errno.ENOENT:
                    continue
                raise
            if not pyfuse3.readdir_reply(token, name, attr, index):
                break

    @filesystem_errors
    async def mkdir(self, parent_inode, name, mode, ctx):
        if parent_inode == 1 and name == b"credentials":
            raise pyfuse3.FUSEError(errno.EEXIST)
        key = self.lock_locations.get((parent_inode, name))
        if key is None:
            raise pyfuse3.FUSEError(errno.EACCES)
        self.store.mkdir_lock(key)
        inode = next(inode for inode, lock in self.lock_inodes.items() if lock == key)
        return await self.getattr(inode)

    @filesystem_errors
    async def rmdir(self, parent_inode, name, ctx):
        key = self.lock_locations.get((parent_inode, name))
        if key is None:
            raise pyfuse3.FUSEError(errno.EACCES)
        self.store.remove_lock(key)

    @filesystem_errors
    async def setattr(self, inode, attr, fields, fh, ctx):
        if fields.update_uid or fields.update_gid:
            raise pyfuse3.FUSEError(errno.EACCES)
        if fields.update_mode:
            if (inode != self.file_inode and inode not in self.temporary_inodes) or stat.S_IMODE(attr.st_mode) != 0o600:
                raise pyfuse3.FUSEError(errno.EACCES)
            if fields.update_size or fields.update_atime or fields.update_mtime:
                raise pyfuse3.FUSEError(errno.EACCES)
        elif inode in self.lock_inodes and not fields.update_size:
            key = self.lock_inodes[inode]
            info = self.store.owns_lock(key)
            self.store.touch_lock(attr.st_atime_ns if fields.update_atime else info.st_atime_ns,
                                  attr.st_mtime_ns if fields.update_mtime else info.st_mtime_ns, key)
        elif inode in self.temporary_inodes and fields.update_size:
            entry = self.temporary_inodes[inode]
            if entry["committed"] or entry["failed"] or not 0 <= attr.st_size <= MAX_BYTES:
                raise pyfuse3.FUSEError(errno.EACCES)
            del entry["data"][attr.st_size:]
            entry["data"].extend(b"\x00" * (attr.st_size - len(entry["data"])))
            entry["dirty"] = True
        else:
            raise pyfuse3.FUSEError(errno.EACCES)
        return await self.getattr(inode)

    @filesystem_errors
    async def open(self, inode, flags, ctx):
        if flags & os.O_ACCMODE != os.O_RDONLY:
            raise pyfuse3.FUSEError(errno.EACCES)
        if inode == self.file_inode:
            return await super().open(2, flags, ctx)
        if inode not in self.temporary_inodes or len(self.handles) >= MAX_HANDLES:
            raise pyfuse3.FUSEError(errno.EACCES)
        entry = dict(self.temporary_inodes[inode])
        entry.update(data=bytearray(entry["data"]), writable=False, dirty=False)
        handle = self.next_handle
        self.next_handle += 1
        self.handles[handle] = entry
        return pyfuse3.FileInfo(fh=handle, direct_io=True, keep_cache=False)

    @filesystem_errors
    async def create(self, parent_inode, name, mode, flags, ctx):
        if parent_inode != 4 or re.fullmatch(br"\.credentials\.json\.tmp\.[0-9a-f]{8}", name) is None:
            raise pyfuse3.FUSEError(errno.EACCES)
        if stat.S_IMODE(mode) != 0o600 or flags & os.O_ACCMODE != os.O_WRONLY:
            raise pyfuse3.FUSEError(errno.EACCES)
        if name in self.temporaries:
            raise pyfuse3.FUSEError(errno.EEXIST)
        if len(self.temporaries) >= 8 or len(self.handles) >= MAX_HANDLES or self.writer is not None:
            raise pyfuse3.FUSEError(errno.EBUSY)
        self.store.owns_all_locks()
        _, baseline, info = self.store.view()
        inode = self.next_inode
        self.next_inode += 1
        entry = {"data": bytearray(), "baseline": baseline, "identity": (info.st_dev, info.st_ino),
                 "writable": True, "dirty": True, "committed": False, "failed": False,
                 "temporary": True, "inode": inode}
        handle = self.next_handle
        self.next_handle += 1
        self.handles[handle] = entry
        self.temporaries[name] = entry
        self.temporary_inodes[inode] = entry
        self.writer = handle
        return pyfuse3.FileInfo(fh=handle, direct_io=True, keep_cache=False), await self.getattr(inode)

    @filesystem_errors
    async def flush(self, fh):
        entry = self.handles[fh]
        if not entry["writable"] or not entry.get("temporary") or entry["committed"]:
            return
        if entry["failed"]:
            raise pyfuse3.FUSEError(errno.EACCES)
        try:
            self.store.owns_all_locks()
            self.store.validate_write(entry["baseline"], entry["identity"], bytes(entry["data"]))
            entry["committed"] = True
        except BaseException:
            entry["failed"] = True
            raise

    @filesystem_errors
    async def rename(self, parent_inode_old, name_old, parent_inode_new, name_new, flags, ctx):
        if (parent_inode_old != 4 or parent_inode_new != 4
                or name_new != b".credentials.json" or flags != 0):
            raise pyfuse3.FUSEError(errno.EACCES)

        entry = self.temporaries.get(name_old)
        if entry is None or entry["failed"] or not entry["committed"]:
            raise pyfuse3.FUSEError(errno.EACCES)
        self.store.commit_atomic(entry["baseline"], entry["identity"], bytes(entry["data"]))
        self.temporaries.pop(name_old)
        self.temporary_inodes.pop(entry["inode"])
        self.file_inode = entry["inode"]
        entry["temporary"] = False

    @filesystem_errors
    async def unlink(self, parent_inode, name, ctx):
        if parent_inode != 4 or name not in self.temporaries:
            raise pyfuse3.FUSEError(errno.EACCES)
        entry = self.temporaries.pop(name)
        self.temporary_inodes.pop(entry["inode"])
        entry["failed"] = True


async def control_requests(store, view):
    descriptor = os.dup(0)
    try:
        async with trio.lowlevel.FdStream(descriptor) as channel:
            buffer = bytearray()
            while True:
                chunk = await channel.receive_some(65536)
                if not chunk:
                    return
                buffer.extend(chunk)
                while b"\n" in buffer:
                    boundary = buffer.index(b"\n")
                    if boundary > MAX_BYTES:
                        raise ValueError("control request exceeds limit")
                    request = decode(bytes(buffer[:boundary]))
                    del buffer[:boundary + 1]
                    if (request.keys() != {"id", "op", "args"} or type(request["id"]) is not int
                            or not 0 < request["id"] < 2 ** 31 or type(request["args"]) is not dict):
                        raise ValueError("invalid control request")
                    args = request["args"]
                    try:
                        result = None
                        if request["op"] == "beginRefresh" and {"oldRefreshSha256"} <= args.keys() <= {"oldRefreshSha256", "requestedScope"}:
                            if "requestedScope" in args and type(args["requestedScope"]) is not str:
                                raise ValueError("invalid native scope")
                            result = store.begin_refresh(args["oldRefreshSha256"], args.get("requestedScope"))
                        elif request["op"] == "commitReceipt" and args.keys() == {"nonce", "tokens"}:
                            store.commit_receipt(args["nonce"], args["tokens"])
                        elif request["op"] == "cancelReceipt" and args.keys() == {"nonce"}:
                            store.cancel_receipt(args["nonce"])
                        elif request["op"] == "getInferenceBinding" and not args:
                            with trio.move_on_after(30) as waiting:
                                while True:
                                    try:
                                        result = store.inference_binding()
                                        break
                                    except FileExistsError:
                                        await trio.sleep(0.01)
                            if waiting.cancelled_caught:
                                raise ValueError("native credential lock is busy")
                        else:
                            raise ValueError("unsupported control operation")
                        reply = {"id": request["id"], "ok": True, "result": result}
                    except (OSError, ValueError, UnicodeError, TypeError, RecursionError):
                        view.report_violation("control", errno.EACCES, ())
                        reply = {"id": request["id"], "ok": False}
                    sys.stdout.buffer.write(encode(reply) + b"\n")
                    sys.stdout.buffer.flush()
                if len(buffer) > MAX_BYTES:
                    raise ValueError("control request exceeds limit")
    except (OSError, ValueError, UnicodeError, RuntimeError):
        view.report_violation("control", errno.EACCES, ())
    finally:
        pyfuse3.terminate()


def doctor():
    if os.getuid() == 0 or os.geteuid() != os.getuid():
        raise ValueError("authfs daemon must run as the normal unprivileged user")
    with open("/proc/filesystems", encoding="ascii") as filesystems:
        if not any(line.split()[-1] == "fuse" for line in filesystems if line.strip()):
            raise ValueError("kernel FUSE support required")
    fuse = os.stat("/dev/fuse", follow_symlinks=False)
    helper = os.stat("/usr/bin/fusermount3", follow_symlinks=False)
    if not stat.S_ISCHR(fuse.st_mode) or fuse.st_uid != 0 or not os.access("/dev/fuse", os.R_OK | os.W_OK):
        raise ValueError("accessible distro /dev/fuse required")
    if (not stat.S_ISREG(helper.st_mode) or helper.st_uid != 0
            or not helper.st_mode & stat.S_ISUID or helper.st_mode & 0o022):
        raise ValueError("root-owned distro setuid /usr/bin/fusermount3 required")
    if not os.access("/usr/bin/fusermount3", os.X_OK):
        raise ValueError("executable distro fusermount3 required")


def bound_process():
    resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (60, 60))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_BYTES, MAX_BYTES))


def main():
    doctor()
    if sys.argv[1:] == ["--doctor"]:
        print("authfs platform prerequisites present; mount/native integration proof still required", flush=True)
        return

    arguments = sys.argv[1:]
    client = "claude" if arguments[:1] == ["--claude"] else "pi"
    literal = arguments[:1] == ["--literal-key"]
    if client == "claude" or literal:
        arguments = arguments[1:]
    if len(arguments) != 3:
        raise SystemExit("usage: agent-safe-authfs [--claude|--literal-key] SOURCE PROVIDER PRIVATE_EMPTY_MOUNTPOINT")
    source, provider, mount = arguments

    filename = "auth.json" if client == "pi" else ".credentials.json"
    if os.path.basename(source) != filename:
        raise ValueError("canonical native credential filename required")
    parent = os.path.dirname(source)
    if client == "claude":
        if os.path.basename(parent) != "credentials":
            raise ValueError("dedicated Claude credentials directory required")
        parent = os.path.dirname(parent)

    mount_info = os.lstat(mount)
    if (not stat.S_ISDIR(mount_info.st_mode) or mount_info.st_uid != os.getuid()
            or mount_info.st_mode & 0o077 or os.listdir(mount)):
        raise ValueError("empty private mount directory required")

    bound_process()

    async def acquire_store():
        with trio.move_on_after(30) as waiting:
            while True:
                try:
                    return Store(parent, provider, client)
                except FileExistsError:
                    await trio.sleep(0.01)
        if waiting.cancelled_caught:
            raise ValueError("native credential lock is busy")

    store = trio.run(acquire_store)
    if store.read_only != literal:
        store.close()
        raise ValueError("native auth type changed from trusted plan")
    os.environ["PATH"] = "/usr/bin"
    view = ClaudeView(store) if client == "claude" else AuthView(store)
    try:
        pyfuse3.init(view, mount, {"fsname=agent-safe-authfs", "default_permissions"})
    except BaseException:
        store.close()
        raise

    async def serve():
        async with trio.open_nursery() as nursery:
            async def stop_on_signal():
                with trio.open_signal_receiver(signal.SIGTERM, signal.SIGINT, signal.SIGHUP) as signals:
                    async for _ in signals:
                        pyfuse3.terminate()
                        return
            nursery.start_soon(stop_on_signal)
            nursery.start_soon(control_requests, store, view)
            await pyfuse3.main()
            nursery.cancel_scope.cancel()
    try:
        trio.run(serve)
    finally:
        try:
            pyfuse3.close(unmount=True)
        finally:
            store.close()


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, RecursionError):
        raise SystemExit("authfs: platform, source integrity or policy check failed") from None
