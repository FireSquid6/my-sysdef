"""Fixed-code service lease supervisor. Invoke with isolated Python -I -S only."""
import fcntl
import os
import resource
import selectors
import signal
import stat
import subprocess
import sys
import shutil


def main():
    if len(sys.argv) != 8:
        raise ValueError("Fixed worker invocation required")
    bun, state, unit, mode, cpu, memory, tasks = sys.argv[1:]
    cpu, memory, tasks = int(cpu), int(memory), int(tasks)
    if not (0 < cpu <= 200 and 0 < memory <= 4 * 1024 ** 3 and 0 < tasks <= 256):
        raise ValueError("Bounded worker resources required")
    if not os.path.isabs(bun) or mode not in ("production", "fixture"):
        raise ValueError("Fixed worker invocation required")

    info = os.lstat(state)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or stat.S_IMODE(info.st_mode) != 0o700 or os.path.realpath(state) != state
            or not os.path.basename(state).startswith("github-job-")):
        raise ValueError("Private worker state required")

    descriptor = os.open(os.path.join(state, ".worker-state"), os.O_RDONLY | os.O_NOFOLLOW)
    marker = os.fstat(descriptor)
    if (not stat.S_ISREG(marker.st_mode) or marker.st_uid != os.getuid()
            or stat.S_IMODE(marker.st_mode) != 0o600 or marker.st_size > 128
            or os.read(descriptor, 129).decode("ascii") != unit):
        raise ValueError("Worker lease marker required")
    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.chdir(state)

    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (32 * 1024 * 1024, 32 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))
    source = os.path.dirname(os.path.abspath(__file__))
    # Explicit immutable house-library path; never import from cwd or PYTHONPATH.
    sys.path.insert(0, os.path.join(os.path.dirname(source), "linux"))
    from cgroups import verify_effective
    verify_effective({"cpu_quota_percent": cpu, "memory_max": str(memory),
                      "memory_swap_max": "0", "tasks_max": tasks}, unit)

    entry = os.path.join(source, "host-worker.ts" if mode == "production" else "fixtures/host-worker.ts")
    environment = {"HOME": state, "TMPDIR": state, "PATH": os.path.dirname(bun),
                   "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
    command = [
        bun, "--no-install", "--no-env-file", "--no-macros", "--config=/dev/null",
        "--tsconfig-override=" + os.path.join(source, "worker-tsconfig.json"), entry,
    ]
    child = subprocess.Popen(
        command, cwd=state, env=environment, stdin=subprocess.PIPE,
        start_new_session=True, close_fds=True,
    )

    wake_read, wake_write = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    signal.set_wakeup_fd(wake_write)
    signal.signal(signal.SIGCHLD, lambda _signal, _frame: None)
    def terminate(_signal, _frame):
        raise SystemExit(1)

    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)

    selector = selectors.DefaultSelector()
    selector.register(0, selectors.EVENT_READ, "lease")
    selector.register(wake_read, selectors.EVENT_READ, "child")
    pending = 0
    total = 0
    try:
        while child.poll() is None:
            for key, _mask in selector.select():
                if key.data == "child":
                    os.read(wake_read, 4096)
                    continue
                data = os.read(0, 65536)
                if not data:
                    return 1
                total += len(data)
                if total > 32 * 1024 * 1024:
                    return 1
                for segment in data.splitlines(keepends=True):
                    pending += len(segment)
                    if pending > 16 * 1024 * 1024:
                        return 1
                    if segment.endswith(b"\n"):
                        pending = 0
                child.stdin.write(data)
                child.stdin.flush()
        return child.wait()
    finally:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
        child.stdin.close()
        selector.close()
        signal.set_wakeup_fd(-1)
        os.close(wake_read)
        os.close(wake_write)
        os.close(descriptor)
        os.chdir("/")
        shutil.rmtree(state)


try:
    raise SystemExit(main())
except (OSError, ValueError, UnicodeError, RuntimeError, ImportError):
    # No diagnostics can contain credentials, incoming JSON or host configuration.
    try:
        os.write(1, b'{"type":"result","ok":false,"stage":"resources"}\n')
    except BrokenPipeError:
        pass
    raise SystemExit(1)
