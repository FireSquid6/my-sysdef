"""Step 2: descriptor-pinned Bubblewrap boundary. No authentication/network routes."""
import ctypes
import errno
import os
import platform
import pwd
import re
import stat
import struct
import tempfile
from contextlib import ExitStack


class EnforcementError(RuntimeError):
    pass


def contains(root, target):
    return target == root or target.startswith(root.rstrip('/') + '/')


def canonical_path(value):
    if not isinstance(value, str) or not value.startswith('/') or re.search(r'[\x00-\x1f\x7f-\x9f]', value):
        raise EnforcementError('expected absolute path')
    if os.path.normpath(value) != value:
        raise EnforcementError('path must already be normalized')
    return value


def pin(path):
    """Reject symlinks in every component atomically, including proc magic links."""
    canonical_path(path)
    if platform.machine() != 'x86_64':
        raise EnforcementError('only Linux x86_64 has a reviewed syscall policy')
    class OpenHow(ctypes.Structure):
        _fields_ = [('flags', ctypes.c_uint64), ('mode', ctypes.c_uint64),
                    ('resolve', ctypes.c_uint64)]
    how = OpenHow(os.O_PATH | os.O_CLOEXEC, 0, 0x04 | 0x02)
    libc = ctypes.CDLL(None, use_errno=True)
    descriptor = libc.syscall(437, -100, os.fsencode(path), ctypes.byref(how), ctypes.sizeof(how))
    if descriptor < 0:
        raise EnforcementError(f'openat2 pin failed for {path}: {os.strerror(ctypes.get_errno())}')
    return descriptor


def mount_paths():
    with open('/proc/self/mountinfo') as stream:
        return [re.sub(r'\\([0-7]{3})', lambda match: chr(int(match[1], 8)), line.split()[4])
                for line in stream]


def reject_nested_mounts(root, mounts=None):
    for mount in mount_paths() if mounts is None else mounts:
        if mount != root and contains(root, mount):
            raise EnforcementError(f'nested host mount under grant: {mount}')


def seccomp_filter():
    """Native x86_64 only; reject x32/foreign ABIs rather than alternate syscall bypasses."""
    instructions = []
    def emit(code, jt=0, jf=0, value=0):
        instructions.append(struct.pack('HBBI', code, jt, jf, value))
    emit(0x20, value=4)  # seccomp_data.arch
    emit(0x15, jt=1, value=0xc000003e)
    emit(0x06, value=0x80000000)
    emit(0x20, value=0)
    emit(0x35, jf=1, value=0x40000000)
    emit(0x06, value=0x80000000)
    # Only INET sockets in the disconnected namespace; never inherit a host socket.
    emit(0x15, jf=5, value=41)
    emit(0x20, value=16)
    emit(0x15, jt=2, value=2)
    emit(0x15, jt=1, value=10)
    emit(0x06, value=0x50000 | errno.EPERM)
    emit(0x06, value=0x7fff0000)
    # Native subprocess pipes need anonymous connected STREAM pairs, never pathname sockets.
    emit(0x15, jf=11, value=53)
    emit(0x20, value=16)
    emit(0x15, jt=1, value=1)  # AF_UNIX
    emit(0x06, value=0x50000 | errno.EPERM)
    emit(0x20, value=24)
    emit(0x54, value=0xfff7f7ff)  # Strip only SOCK_CLOEXEC | SOCK_NONBLOCK.
    emit(0x15, jt=1, value=1)  # SOCK_STREAM
    emit(0x06, value=0x50000 | errno.EPERM)
    emit(0x20, value=32)
    emit(0x15, jt=1, value=0)  # Default protocol only.
    emit(0x06, value=0x50000 | errno.EPERM)
    emit(0x06, value=0x7fff0000)
    denied = [425, 426, 427,
              101, 155, 161, 165, 166, 248, 249, 250, 272, 303, 304, 308,
              310, 311, 312, 317, 321, 428, 429, 430, 431, 432, 433, 438, 442]
    for syscall in denied:
        emit(0x15, jf=1, value=syscall)
        emit(0x06, value=0x50000 | errno.EPERM)
    emit(0x15, jf=1, value=435)  # clone3 must fall back to inspectable clone flags
    emit(0x06, value=0x50000 | errno.ENOSYS)
    emit(0x15, jf=4, value=56)
    emit(0x20, value=16)
    emit(0x54, value=0x7e020000)
    emit(0x15, jt=1, value=0)
    emit(0x06, value=0x50000 | errno.EPERM)
    emit(0x06, value=0x7fff0000)
    return b''.join(instructions)


def mediated_auth_mount(root):
    with open('/proc/self/mountinfo') as stream:
        for line in stream:
            fields = line.split()
            target = re.sub(r'\\([0-7]{3})', lambda match: chr(int(match[1], 8)), fields[4])
            if target != root:
                continue
            separator = fields.index('-')
            kind, source = fields[separator + 1:separator + 3]
            return (kind == 'fuse' or kind.startswith('fuse.')) and source == 'agent-safe-authfs'
    return False


def filesystem_type(descriptor):
    buffer = ctypes.create_string_buffer(256)
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.fstatfs(descriptor, ctypes.byref(buffer)) != 0:
        raise EnforcementError('cannot verify native auth filesystem')
    return ctypes.c_long.from_buffer(buffer).value


def private_state(path):
    descriptor = pin(path)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise EnforcementError('private state must be an existing user-owned mode-0700 directory')
    finally:
        os.close(descriptor)


TRUSTED_ENV = {
    'PI_CODING_AGENT_DIR', 'PI_OFFLINE', 'CLAUDE_CONFIG_DIR',
    'DISABLE_AUTOUPDATER', 'DISABLE_INSTALLATION_CHECKS',
    'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'OPENCODE_DISABLE_PROJECT_CONFIG',
    'OPENCODE_DISABLE_CLAUDE_CODE', 'OPENCODE_DISABLE_MODELS_FETCH',
    'OPENCODE_DISABLE_FILEWATCHER', 'OPENCODE_DISABLE_FFF', 'OPENCODE_CONFIG',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HOME', 'LANG', 'TERM',
}


class Boundary:
    def __init__(self, spec, relay_fds=None, approved_fds=None, access_fds=None, github_fds=None):
        self.stack = ExitStack()
        self.fds = []
        self.approved_fds = approved_fds or {}
        for descriptor in self.approved_fds.values():
            self.stack.callback(os.close, descriptor)
        try:
            self.args = self.prepare(spec, relay_fds, access_fds, github_fds)
        except BaseException:
            self.stack.close()
            raise

    def close(self):
        self.stack.close()

    def source(self, path):
        if path in self.approved_fds:
            descriptor = self.approved_fds[path]
            reject_nested_mounts(os.readlink(f'/proc/self/fd/{descriptor}'))
        else:
            descriptor = pin(path)
            self.stack.callback(os.close, descriptor)
        self.fds.append(descriptor)
        info = os.fstat(descriptor)
        if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
            raise EnforcementError('mount source must be a regular file or directory')
        return str(descriptor)

    def prepare(self, spec, relay_fds, access_fds, github_fds):
        if platform.system() != 'Linux' or platform.machine() != 'x86_64':
            raise EnforcementError('reviewed backend requires Linux x86_64')
        private_state(spec['state'])
        closure = spec['closure']
        if not closure or len(set(closure)) != len(closure):
            raise EnforcementError('exact nonempty closure required')
        for root in closure:
            if not re.fullmatch(r'/nix/store/[0-9a-z]{32}-[^/\x00-\x1f]+', canonical_path(root)):
                raise EnforcementError('closure members must be individual canonical store roots')
        argv = spec['argv']
        if not argv or not all(isinstance(arg, str) and '\0' not in arg for arg in argv):
            raise EnforcementError('explicit argv required')
        binary = canonical_path(argv[0])
        if not any(contains(root, binary) for root in closure):
            raise EnforcementError('binary is outside selected closure')
        paths = spec['path']
        if not paths or any(not any(contains(root, canonical_path(entry)) for root in closure) for entry in paths):
            raise EnforcementError('PATH entries must belong to selected closure')
        approved = spec.get('approvedGrants', [])
        if set(self.approved_fds) != {grant['path'] for grant in approved}:
            raise EnforcementError('approved grants require exact transferred descriptors, never path re-pinning')
        grants = spec['grants'] + approved
        protected = ['/proc', '/dev', '/sys', '/nix', '/run', '/usr', '/etc', '/bin',
                     '/sbin', '/lib', '/lib64', '/boot', '/root', '/home/agent-safe', '/agent-safe', '/tmp']
        for index, grant in enumerate(grants):
            root = canonical_path(grant['path'])
            if grant['mode'] not in ['ro', 'rw'] or root == '/':
                raise EnforcementError('invalid canonical grant')
            if any(contains(root, reserved) or contains(reserved, root) for reserved in protected if reserved != '/tmp'):
                raise EnforcementError('grant overlaps a reserved runtime path')
            # /tmp itself is private; fixture subtrees may be direct canonical grants.
            if root == '/tmp' or contains(root, spec['state']) or contains(spec['state'], root):
                raise EnforcementError('grant overlaps private state/runtime')
            if any(contains(root, other['path']) or contains(other['path'], root) for other in grants[:index]):
                raise EnforcementError('overlapping grants')
            reject_nested_mounts(root)
        cwd = canonical_path(spec['cwd'])
        if not any(contains(grant['path'], cwd) for grant in grants):
            raise EnforcementError('cwd must be in a grant')
        args = [spec['bwrap'], '--unshare-all', '--unshare-user', '--disable-userns',
                '--assert-userns-disabled', '--die-with-parent', '--cap-drop', 'ALL',
                '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
                '--dir', '/home/agent-safe', '--dir', '/home/agent-safe/.config',
                '--dir', '/home/agent-safe/.cache', '--dir', '/home/agent-safe/.local/share']
        environment = {'HOME': '/home/agent-safe', 'USER': 'agent-safe', 'LOGNAME': 'agent-safe',
                       'PATH': ':'.join(paths), 'TMPDIR': '/tmp', 'LANG': 'C.UTF-8',
                       'TERM': 'xterm-256color', 'XDG_CONFIG_HOME': '/home/agent-safe/.config',
                       'XDG_CACHE_HOME': '/home/agent-safe/.cache',
                       'XDG_DATA_HOME': '/home/agent-safe/.local/share'}
        for name, value in spec.get('env', {}).items():
            if name not in TRUSTED_ENV or not isinstance(value, str) or '\0' in value:
                raise EnforcementError(f'unapproved trusted adapter environment: {name}')
            if name == 'HOME' and (not spec.get('trustedState') or value != '/agent-safe/config/home'):
                raise EnforcementError('adapter HOME must be readonly /agent-safe/config/home')
            if name == 'HTTPS_PROXY' and not re.fullmatch(r'http://127\.0\.0\.1:[1-9][0-9]{0,4}', value):
                raise EnforcementError('relay proxy must be namespace IPv4 loopback')
            environment[name] = value
        for name, descriptors in [('RELAY', relay_fds), ('ACCESS', access_fds), ('GITHUB', github_fds)]:
            if descriptors is not None:
                environment[f'AGENT_SAFE_{name}_READ_FD'] = str(descriptors[0])
                environment[f'AGENT_SAFE_{name}_WRITE_FD'] = str(descriptors[1])
                self.fds.extend(descriptors)
        for name, value in environment.items():
            args.extend(['--setenv', name, value])
        if spec.get('trustedState', False):
            for name, destination, mode in [('config', '/agent-safe/config', '--ro-bind-fd'),
                                            ('data', '/agent-safe/state', '--bind-fd')]:
                source = os.path.join(spec['state'], name)
                private_state(source)
                reject_nested_mounts(source)
                args.extend([mode, self.source(source), destination])
        views = spec.get('nativeAuthViews', [])
        if not isinstance(views, list) or len(views) > 1:
            raise EnforcementError('at most one mediated native auth view is allowed')
        home = os.path.realpath(pwd.getpwuid(os.getuid()).pw_dir)
        for view in views:
            if (not isinstance(view, dict) or set(view) != {'client', 'provider', 'source', 'destination', 'identity'}
                    or view['client'] not in ['pi', 'claude']
                    or view['provider'] not in ['anthropic', 'openai-codex']
                    or (view['client'] == 'claude' and view['provider'] != 'anthropic')):
                raise EnforcementError('invalid mediated native auth view')
            source = canonical_path(view['source'])
            destination = canonical_path(view['destination'])
            identity = view['identity']
            if (not isinstance(identity, dict) or set(identity) != {'device', 'inode', 'filesystemType'}
                    or any(type(value) is not int or value < 0 for value in identity.values())
                    or identity['filesystemType'] != 0x65735546):
                raise EnforcementError('native auth requires verified FUSE identity')
            if (destination in ['/', '/tmp', '/home', home]
                    or any(contains(destination, root) or contains(root, destination)
                           for root in protected if root != '/tmp')
                    or contains(destination, spec['state']) or contains(spec['state'], destination)):
                raise EnforcementError('native auth view overlaps runtime/control paths')
            if any(contains(root['path'], target) or contains(target, root['path'])
                   for root in grants for target in [source, destination]):
                raise EnforcementError('native auth view overlaps a policy grant')
            reject_nested_mounts(source)
            descriptor = self.source(source)
            info = os.fstat(int(descriptor))
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                    or stat.S_IMODE(info.st_mode) != 0o700
                    or info.st_dev != identity['device'] or info.st_ino != identity['inode']
                    or filesystem_type(int(descriptor)) != identity['filesystemType']
                    or not mediated_auth_mount(source)):
                raise EnforcementError('native auth view identity changed or is not mediated FUSE')
            args.extend(['--bind-fd', descriptor, destination])
        if spec.get('nativeConfigLocks') is not None:
            if (spec['nativeConfigLocks'] != 'pi' or not spec.get('trustedState')
                    or environment.get('PI_CODING_AGENT_DIR') != '/agent-safe/config/pi'):
                raise EnforcementError('unsupported native configuration lock view')
            config = os.path.join(spec['state'], 'config', 'pi')
            args.extend(['--tmpfs', '/agent-safe/config/pi'])
            for name in ['settings.json', 'models.json', 'SYSTEM.md', 'APPEND_SYSTEM.md']:
                descriptor = self.source(os.path.join(config, name))
                if not stat.S_ISREG(os.fstat(int(descriptor)).st_mode):
                    raise EnforcementError('native configuration must be regular immutable files')
                args.extend(['--ro-bind-fd', descriptor, '/agent-safe/config/pi/' + name])
            auth = os.path.join(config, 'auth.json')
            if not stat.S_ISLNK(os.lstat(auth).st_mode):
                raise EnforcementError('Pi auth requires an explicit native auth link')
            target = canonical_path(os.readlink(auth))
            if (not contains('/agent-safe/state', target)
                    and not any(view['client'] == 'pi' and target == view['destination'] + '/auth.json'
                                for view in views)):
                raise EnforcementError('Pi auth link must target private state or mediated native auth')
            args.extend(['--symlink', target, '/agent-safe/config/pi/auth.json'])
        for root in closure:
            args.extend(['--ro-bind-fd', self.source(root), root])
        for grant in grants:
            args.extend(['--ro-bind-fd' if grant['mode'] == 'ro' else '--bind-fd',
                         self.source(grant['path']), grant['path']])
        policy = self.stack.enter_context(tempfile.TemporaryFile())
        policy.write(seccomp_filter())
        policy.flush()
        policy.seek(0)
        self.fds.append(policy.fileno())
        args.extend(['--seccomp', str(policy.fileno()), '--chdir', cwd, '--', *argv])
        return args
