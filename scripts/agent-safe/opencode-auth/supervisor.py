"""Fixed host-auth bootstrap: kernel gate precedes SDK exec; no model commands."""
import errno
import json
import os
from pathlib import Path
import selectors
import re
import signal
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'linux'))
from cgroups import verify_effective

MAX_INIT = 131072
MAX_READY = 8192


def emit(kind, value):
    data = ('AGENT_SAFE_AUTH_' + kind + ' ' + json.dumps(value, separators=(',', ':')) + '\n').encode()
    if len(data) > 16384:
        raise RuntimeError('control frame limit')
    os.write(2, data)


def initial():
    deadline = time.monotonic() + 30
    data = bytearray()
    import select
    while len(data) <= MAX_INIT:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([0], [], [], remaining)[0]:
            raise RuntimeError('initialization expired')
        value = os.read(0, 1)
        if not value:
            raise RuntimeError('controller channel closed')
        if value == b'\n':
            result = json.loads(data)
            if set(result) != {'config', 'limits', 'unit', 'parentPID', 'parentStart'}:
                raise RuntimeError('unknown initialization field')
            return result
        data += value
    raise RuntimeError('initialization limit')


def process_start(pid):
    text = Path(f'/proc/{pid}/stat').read_text()
    return text[text.rfind(')') + 2:].split()[19]


def member(pid, expected):
    text = Path(f'/proc/{pid}/cgroup').read_text().splitlines()
    return [line for line in text if line.startswith('0::')] == ['0::' + expected.removeprefix('/sys/fs/cgroup')]


def child_exec(binary, config_read, ready_write, error_write):
    copies = [os.dup(fd) for fd in [config_read, ready_write, error_write]]
    for source, target in zip(copies, [3, 4, 2]):
        os.dup2(source, target, inheritable=True)
    for name in os.listdir('/proc/self/fd'):
        fd = int(name)
        if fd > 4:
            try:
                os.close(fd)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise
    os.chdir('/')
    os.execve(binary, [binary], {'HOME': '/nonexistent', 'PATH': ''})


def main():
    spec = initial()
    if type(spec['parentPID']) is not int or spec['parentPID'] <= 0:
        raise RuntimeError('invalid controller lease')
    parent = os.pidfd_open(spec['parentPID'])
    if process_start(spec['parentPID']) != spec['parentStart'] or Path(f"/proc/{spec['parentPID']}").stat().st_uid != os.getuid():
        raise RuntimeError('controller identity changed')
    poller = selectors.DefaultSelector()
    poller.register(parent, selectors.EVENT_READ, 'parent')
    if poller.select(0):
        raise RuntimeError('controller already gone')
    if not isinstance(spec['unit'], str) or not re.fullmatch(r'agent-safe-opencode-auth-[a-f0-9]{32}\.service', spec['unit']):
        raise RuntimeError('invalid dedicated unit')
    import select
    if select.select([0], [], [], 0)[0]:
        raise RuntimeError('controller channel closed or sent premature model bytes')
    effective = verify_effective(spec['limits'], spec['unit'])
    emit('ENFORCED', {'unit': spec['unit'], 'effective': effective})
    binary = str(HERE.parents[1] / 'bin/agent-safe-opencode-auth-worker')
    payload = json.dumps(spec['config'], ensure_ascii=False, separators=(',', ':')).encode()
    if len(payload) > 65536:
        raise RuntimeError('configuration limit')
    config_read, config_write = os.pipe2(os.O_CLOEXEC)
    ready_read, ready_write = os.pipe2(os.O_CLOEXEC)
    error_read, error_write = os.pipe2(os.O_CLOEXEC)
    pid = os.fork()
    if pid == 0:
        try:
            child_exec(binary, config_read, ready_write, error_write)
        finally:
            os._exit(126)
    for fd in [config_read, ready_write, error_write]:
        os.close(fd)
    child = os.pidfd_open(pid)
    poller.register(child, selectors.EVENT_READ, 'child')
    for fd, kind in [(config_write, 'config'), (ready_read, 'ready'), (error_read, 'error')]:
        os.set_blocking(fd, False)
        poller.register(fd, selectors.EVENT_WRITE if kind == 'config' else selectors.EVENT_READ, kind)
    pending = memoryview(payload)
    readiness = bytearray()
    diagnostics = 0
    deadline = time.monotonic() + 90
    accepted = False
    while True:
        remaining = None if accepted else max(0, deadline - time.monotonic())
        events = poller.select(remaining)
        if not events:
            raise RuntimeError('native readiness expired')
        for key, _mask in events:
            kind, fd = key.data, key.fd
            if kind == 'parent':
                # Main-process exit makes systemd stop the entire control group.
                return 78
            if kind == 'child':
                _pid, status = os.waitpid(pid, 0)
                return os.waitstatus_to_exitcode(status)
            if kind == 'config':
                written = os.write(fd, pending[:65536])
                pending = pending[written:]
                if not pending:
                    poller.unregister(fd)
                    os.close(fd)
            elif kind == 'error':
                data = os.read(fd, 4096)
                diagnostics += len(data)
                if diagnostics > 65536:
                    raise RuntimeError('native diagnostics limit')
                if not data:
                    poller.unregister(fd)
                    os.close(fd)
            elif kind == 'ready':
                data = os.read(fd, 4096)
                readiness += data
                if len(readiness) > MAX_READY:
                    raise RuntimeError('readiness limit')
                if b'\n' in readiness:
                    line, trailing = readiness.split(b'\n', 1)
                    ready = json.loads(line)
                    expected_keys = {'ready', 'provider', 'credentialID', 'method', 'operation', 'guestPrepared', 'guestDirectory'}
                    if set(ready) != expected_keys or trailing or ready.get('ready') is not True or ready.get('provider') != spec['config']['provider'] or ready.get('guestDirectory') != spec['config']['guestDirectory'] or not member(pid, effective['path']):
                        raise RuntimeError('native readiness refused')
                    emit('READY', {'unit': spec['unit'], 'effective': effective, 'pid': pid, 'metadata': ready})
                    accepted = True
                    poller.unregister(fd)
                    os.close(fd)
                elif not data:
                    raise RuntimeError('native readiness channel closed')


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, lambda *_args: sys.exit(0))
    signal.signal(signal.SIGINT, lambda *_args: sys.exit(0))
    try:
        sys.exit(main())
    except Exception:
        emit('FAILURE', {'reason': 'bounded authentication bootstrap failed'})
        sys.exit(125)
