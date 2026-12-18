"""Host-only, one-shot approval descriptor receiver; socket never reaches the guest."""
import array
import fcntl
import json
import os
import socket
import stat
import struct
from isolation import EnforcementError, canonical_path, private_state


def receive_grants(expected, session, ticket):
    if not expected or len(expected) > 128 or set(ticket) != {'directory', 'token', 'session'}:
        raise EnforcementError('invalid approved descriptor bootstrap')
    if ticket['session'] != session or not isinstance(ticket['token'], str) or len(ticket['token']) < 32:
        raise EnforcementError('approval bootstrap is not session-bound')
    directory = canonical_path(ticket['directory'])
    private_state(directory)
    endpoint = os.path.join(directory, 'approvals.sock')
    info = os.lstat(endpoint)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise EnforcementError('approval bootstrap socket must be private and user-owned')
    descriptors = {}
    received = []
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET) as transport:
            transport.settimeout(5)
            transport.connect(endpoint)
            credentials = transport.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
            _, uid, _ = struct.unpack('3i', credentials)
            if uid != os.getuid():
                raise EnforcementError('approval bootstrap peer uid differs')
            transport.sendall(json.dumps({'session': session, 'token': ticket['token']}).encode())

            def packet(want_fd):
                payload, ancillary, flags, _ = transport.recvmsg(65536, socket.CMSG_SPACE(4 * 128), socket.MSG_CMSG_CLOEXEC)
                fds = []
                for level, kind, data in ancillary:
                    if level != socket.SOL_SOCKET or kind != socket.SCM_RIGHTS:
                        raise EnforcementError('unexpected descriptor ancillary message')
                    values = array.array('i')
                    values.frombytes(data[:len(data) - len(data) % values.itemsize])
                    fds.extend(values)
                    received.extend(values)
                if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or len(fds) != int(want_fd):
                    raise EnforcementError('truncated approval packet or incorrect descriptor count')
                return json.loads(payload), fds

            header, _ = packet(False)
            if header != {'session': session, 'count': len(expected)}:
                raise EnforcementError('approval header differs from trusted launch plan')
            for grant in expected:
                metadata, fds = packet(True)
                if metadata != grant or set(metadata) != {'path', 'mode', 'recursive'}:
                    raise EnforcementError('approved descriptor metadata differs from trusted launch plan')
                descriptor = fds[0]
                info = os.fstat(descriptor)
                if not fcntl.fcntl(descriptor, fcntl.F_GETFL) & os.O_PATH:
                    raise EnforcementError('approval must transfer an O_PATH descriptor')
                if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                    raise EnforcementError('approved object is not a directory or regular file')
                if type(grant['recursive']) is not bool or stat.S_ISDIR(info.st_mode) != grant['recursive']:
                    raise EnforcementError('nonrecursive directory grants cannot be mounted safely')
                if grant['path'] in descriptors:
                    raise EnforcementError('duplicate approved descriptor path')
                descriptors[grant['path']] = descriptor
            payload, ancillary, flags, _ = transport.recvmsg(1, socket.CMSG_SPACE(4 * 128), socket.MSG_CMSG_CLOEXEC)
            for level, kind, data in ancillary:
                if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
                    extra = array.array('i'); extra.frombytes(data[:len(data) - len(data) % extra.itemsize])
                    received.extend(extra)
            if payload or ancillary or flags & ~socket.MSG_CMSG_CLOEXEC:
                raise EnforcementError('unexpected trailing approval packet')
        return descriptors
    except BaseException:
        for descriptor in received:
            os.close(descriptor)
        raise
