// Diagnostic only: generated empty environment and private namespaces, never a production entry.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (Bun.version !== "1.4.4" || process.platform !== "linux") throw Error("Probe requires Linux Bun 1.4.4");
const root = await mkdtemp(join(tmpdir(), "agent-safe-host-proc-"));
const bootstrap = new URL("./bootstrap.ts", import.meta.url).pathname;
const source = new URL("..", import.meta.url).pathname;
const target = `
  import {readFile,readlink,stat} from "node:fs/promises";
  import {hardenBootstrapProcess} from ${JSON.stringify(bootstrap)};
  const names=["RELAY","ACCESS","GITHUB"].flatMap(lane=>
    ["READ","WRITE"].map(side=>"AGENT_SAFE_"+lane+"_"+side+"_FD"));
  const descriptors=names.map(name=>Number(process.env[name]));
  const stdin=Bun.stdin.stream().getReader();
  async function phase(name) {
    const identities=await Promise.all(descriptors.map(async fd=>{
      const info=await stat("/proc/self/fd/"+fd);
      return info.dev+":"+info.ino;
    }));
    if(new Set(identities).size!==6) throw Error("Expected six retained FIFO objects");
    console.log(JSON.stringify({phase:name,pid:process.pid,retained:identities.length,
      userNamespace:await readlink("/proc/self/ns/user"),
      uidMap:await readFile("/proc/self/uid_map","utf8")}));
    if((await stdin.read()).done) throw Error("Host inspection handshake closed");
  }
  await phase("before");
  hardenBootstrapProcess();
  await phase("after");
  await stdin.cancel();
  stdin.releaseLock();
`;
const launcher = `
import errno, fcntl, json, os, struct, subprocess, sys

def result(function):
    try: return {'allowed': True, 'value': function()}
    except OSError as error:
        return {'allowed': False, 'errno': errno.errorcode.get(error.errno, str(error.errno))}

def text(path):
    with open(path) as stream: return stream.read(16384)

def target_pid(parent, namespace_pid):
    candidates = [parent]
    while candidates:
        candidate = candidates.pop()
        status = text('/proc/' + str(candidate) + '/status')
        mapping = next((line.split()[1:] for line in status.splitlines() if line.startswith('NSpid:')), [])
        if len(mapping) > 1 and mapping[-1] == str(namespace_pid): return candidate
        children = text('/proc/' + str(candidate) + '/task/' + str(candidate) + '/children')
        candidates.extend(map(int, children.split()))
    raise RuntimeError('Could not identify private bootstrap host PID')

def inspect(pid, inherited, expected):
    matched, denied = 0, []
    for descriptor in inherited:
        try:
            opened = os.open('/proc/' + str(pid) + '/fd/' + str(descriptor), os.O_RDONLY | os.O_NONBLOCK)
            try:
                info = os.fstat(opened)
                if str(info.st_dev) + ':' + str(info.st_ino) in expected: matched += 1
            finally: os.close(opened)
        except OSError as error: denied.append(errno.errorcode.get(error.errno, str(error.errno)))
    return {'fdDirectory': result(lambda: len(os.listdir('/proc/' + str(pid) + '/fd'))),
        'reopenedExpectedPipes': matched, 'pipeOpenErrors': denied,
        'environ': result(lambda: len(open('/proc/' + str(pid) + '/environ', 'rb').read(65536))),
        'userNamespace': result(lambda: os.readlink('/proc/' + str(pid) + '/ns/user')),
        'uidMap': result(lambda: text('/proc/' + str(pid) + '/uid_map')),
        'uidStatus': result(lambda: next(line for line in
            text('/proc/' + str(pid) + '/status').splitlines() if line.startswith('Uid:')))}

environment, inherited, descriptors = {}, [], []
for lane in ['RELAY', 'ACCESS', 'GITHUB']:
    request_read, request_write = os.pipe()
    response_read, response_write = os.pipe()
    descriptors.extend([request_read, request_write, response_read, response_write])
    inherited.extend([response_read, request_write])
    environment['AGENT_SAFE_' + lane + '_READ_FD'] = str(response_read)
    environment['AGENT_SAFE_' + lane + '_WRITE_FD'] = str(request_write)
expected = {str(os.fstat(fd).st_dev) + ':' + str(os.fstat(fd).st_ino) for fd in inherited}
command = ['/usr/bin/bwrap', '--unshare-all', '--unshare-user',
    '--disable-userns', '--assert-userns-disabled',
    '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/nix/store', '/nix/store', '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', sys.argv[4], sys.argv[4], '--ro-bind', sys.argv[3], sys.argv[3],
    '--chdir', sys.argv[3], '--clearenv']
for name, value in environment.items(): command.extend(['--setenv', name, value])
command.extend([sys.argv[1], '--no-env-file', '--config=/dev/null', '--eval', sys.argv[2]])
child = subprocess.Popen(command, env={}, pass_fds=tuple(inherited),
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
try:
    report = {'caller': {'uid': os.getuid(), 'userNamespace': os.readlink('/proc/self/ns/user'),
        'uidMap': text('/proc/self/uid_map')}, 'phases': []}
    for phase in ['before', 'after']:
        line = child.stdout.readline()
        if not line:
            raise RuntimeError('Private bootstrap stopped; stderr bytes ' + str(len(child.stderr.read())))
        inside = json.loads(line)
        assert inside['phase'] == phase and inside['retained'] == 6
        if phase == 'before':
            pid = target_pid(child.pid, inside['pid'])
            namespace = os.open('/proc/' + str(pid) + '/ns/user', os.O_RDONLY)
            try:
                owner = bytearray(4)
                fcntl.ioctl(namespace, 0xb704, owner)
                report['targetUserNamespaceOwnerUid'] = struct.unpack('I', owner)[0]
            finally: os.close(namespace)
        report['phases'].append({'phase': phase, 'inside': inside,
            'host': inspect(pid, inherited, expected)})
        child.stdin.write(b'x'); child.stdin.flush()
    child.stdin.close()
    assert child.wait() == 0
    assert report['phases'][0]['host']['reopenedExpectedPipes'] == 6, 'Positive control failed'
    assert report['targetUserNamespaceOwnerUid'] == report['caller']['uid'], 'Wrong namespace owner'
    assert report['phases'][0]['inside']['userNamespace'] != report['caller']['userNamespace']
    print(json.dumps(report))
finally:
    if child.poll() is None: child.kill(); child.wait()
    for descriptor in descriptors: os.close(descriptor)
`;
try {
  const child = Bun.spawn(
    ["/usr/bin/python3", "-I", "-c", launcher, process.execPath, target, root, source],
    { env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [status, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  if (status !== 0) throw Error(`Generated host /proc probe failed; stderr: ${stderr}`);
  console.log(stdout.trim());
} finally { await rm(root, { recursive: true, force: true }); }
