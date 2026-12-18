#!/usr/bin/env python3
"""Private host worker. stdin is a live JSON-lines lease, not guest stdin."""
import base64
import fcntl
import json
import os
import pty
import queue
import select
import signal
import subprocess
import sys
import termios
import threading

from isolation import Boundary, EnforcementError
from cgroups import verify_effective
from pinned import receive_grants


def read_command():
    line = bytearray()
    while len(line) <= 1024 * 1024:
        byte = os.read(0, 1)
        if not byte or byte == b'\n':
            break
        line.extend(byte)
    return json.loads(line)


def run(spec, fixture_only=False):
    # The fixture entry point proves step 2 independently, never used by the public runner.
    if not fixture_only:
        effective = verify_effective(spec['limits'], spec['unit'])
        print('AGENT_SAFE_LIMITS ' + json.dumps(effective), file=sys.stderr, flush=True)
    approved_fds = None
    if spec.get('approvedGrants'):
        print('AGENT_SAFE_BOOTSTRAP ' + json.dumps({'pid': os.getpid(), 'unit': spec['unit']}), file=sys.stderr, flush=True)
        command = read_command()
        if set(command) != {'pins'}:
            raise EnforcementError('approved descriptor bootstrap is required before launch')
        approved_fds = receive_grants(spec['approvedGrants'], spec['approvalSession'], command['pins'])
    channels = {}
    for name in ['relay', 'access', 'github']:
        if spec.get(name, False):
            request_read, request_write = os.pipe2(os.O_CLOEXEC)
            response_read, response_write = os.pipe2(os.O_CLOEXEC)
            channels[name] = {'request_read': request_read, 'request_write': request_write,
                              'response_read': response_read, 'response_write': response_write,
                              'responses': queue.Queue(maxsize=16)}
    def guest_fds(name):
        channel = channels.get(name)
        return (channel['response_read'], channel['request_write']) if channel else None
    inputs = queue.Queue(maxsize=16)
    cancel_read, cancel_write = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
    boundary = Boundary(spec, guest_fds('relay'), approved_fds,
                        access_fds=guest_fds('access'), github_fds=guest_fds('github'))
    master, slave = pty.openpty()
    os.set_blocking(master, False)
    process = None
    cancelled = threading.Event()

    def stop(*_):
        cancelled.set()
        try:
            os.write(cancel_write, b'S')
        except BlockingIOError:
            pass
        if process is not None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def control():
        try:
            pending = b''
            while True:
                chunk = os.read(0, 65536)
                if not chunk:
                    break
                pending += chunk
                if len(pending) > 1024 * 1024:
                    raise EnforcementError('oversized lease command')
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    message = json.loads(line)
                    if set(message) == {'input', 'id'}:
                        payload = base64.b64decode(message['input'], validate=True)
                        if len(payload) > 65536 or type(message['id']) is not int or message['id'] < 0:
                            raise EnforcementError('invalid terminal input frame')
                        inputs.put_nowait((message['id'], payload))
                    elif (set(message) - {'id'}) in [{'relayResponse'}, {'accessResponse'}, {'githubResponse'}]:
                        name = next(name for name in ['relay', 'access', 'github'] if name + 'Response' in message)
                        if set(message) != {name + 'Response', 'id'} or name not in channels:
                            raise EnforcementError('unavailable operation channel')
                        payload = base64.b64decode(message[name + 'Response'], validate=True)
                        if len(payload) > 65536 or type(message['id']) is not int or message['id'] < 0:
                            raise EnforcementError('invalid operation response frame')
                        channels[name]['responses'].put_nowait((message['id'], payload))
                    elif message == {'stop': True}:
                        return
                    else:
                        raise EnforcementError('unknown lease command')
        except (ValueError, OSError, EnforcementError, queue.Full):
            pass
        finally:
            stop()

    def terminal_input():
        try:
            while not cancelled.is_set():
                identity, payload = inputs.get()
                offset = 0
                while offset < len(payload):
                    readable, writable, _ = select.select([cancel_read], [master], [])
                    if readable or cancelled.is_set():
                        return
                    if writable:
                        try:
                            offset += os.write(master, payload[offset:])
                        except BlockingIOError:
                            continue
                os.write(2, f'AGENT_SAFE_INPUT_ACK {identity}\n'.encode())
        except OSError:
            stop()

    def channel_requests(name, channel):
        try:
            while True:
                chunk = os.read(channel['request_read'], 3000)
                if not chunk:
                    if name == 'github':
                        os.write(2, b'AGENT_SAFE_GITHUB_EOF\n')
                    break
                os.write(2, f'AGENT_SAFE_{name.upper()} '.encode() + base64.b64encode(chunk) + b'\n')
        except OSError:
            stop()

    def channel_responses(name, channel):
        try:
            while not cancelled.is_set():
                identity, payload = channel['responses'].get()
                offset = 0
                while offset < len(payload):
                    offset += os.write(channel['response_write'], payload[offset:])
                os.write(2, f'AGENT_SAFE_{name.upper()}_ACK {identity}\n'.encode())
        except OSError:
            stop()

    def terminal():
        os.umask(0o077)
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)

    previous = {sig: signal.signal(sig, stop) for sig in [signal.SIGTERM, signal.SIGINT, signal.SIGHUP]}
    try:
        process = subprocess.Popen(boundary.args, stdin=slave, stdout=slave, stderr=slave,
                                   close_fds=True, pass_fds=tuple(boundary.fds),
                                   start_new_session=True, preexec_fn=terminal, env={})
        os.close(slave)
        slave = -1
        for name, channel in channels.items():
            for descriptor_name in ['request_write', 'response_read']:
                os.close(channel[descriptor_name])
                channel[descriptor_name] = None
            threading.Thread(target=channel_requests, args=(name, channel), daemon=True).start()
            threading.Thread(target=channel_responses, args=(name, channel), daemon=True).start()
        if cancelled.is_set():
            stop()
        threading.Thread(target=control, daemon=True).start()
        threading.Thread(target=terminal_input, daemon=True).start()
        while True:
            try:
                select.select([master], [], [])
                data = os.read(master, 65536)
            except OSError as error:
                if error.errno == 5:  # Linux PTY EOF
                    break
                raise
            if not data:
                break
            offset = 0
            while offset < len(data):
                offset += os.write(1, data[offset:])
        code = process.wait()
        return code if code >= 0 else 128 - code
    finally:
        stop()
        if process is not None:
            process.wait()
        os.close(master)
        if slave >= 0:
            os.close(slave)
        boundary.close()
        for channel in channels.values():
            for name in ['request_read', 'request_write', 'response_read', 'response_write']:
                if channel[name] is not None:
                    os.close(channel[name])
        os.close(cancel_read)
        os.close(cancel_write)
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == '__main__':
    try:
        specification = read_command()
        fixture = sys.argv[1:] == ['--fixture-isolation-only']
        if sys.argv[1:] and not fixture:
            raise EnforcementError('unknown worker mode')
        sys.exit(run(specification, fixture))
    except (EnforcementError, KeyError, TypeError, ValueError, OSError) as error:
        print(f'agent-safe enforcement refused: {error}', file=sys.stderr, flush=True)
        sys.exit(125)
