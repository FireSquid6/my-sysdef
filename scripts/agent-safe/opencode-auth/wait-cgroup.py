"""Fixture synchronization on owned members' pidfds, then kernel emptiness."""
import json
import os
from pathlib import Path
import select
import sys

spec = json.loads(sys.stdin.buffer.readline(4097))
root = Path(spec['path'])
if not str(root).startswith('/sys/fs/cgroup/') or not root.name.startswith('agent-safe-opencode-auth-') or '..' in root.parts:
    raise RuntimeError('dedicated fixture cgroup required')
try:
    members = (root / 'cgroup.procs').read_text().split()
except FileNotFoundError:
    members = []
poller = select.poll()
watching = set()
for member in members:
    try:
        descriptor = os.pidfd_open(int(member))
    except ProcessLookupError:
        continue
    poller.register(descriptor, select.POLLIN)
    watching.add(descriptor)
print('watching', flush=True)
while watching:
    for descriptor, _events in poller.poll():
        poller.unregister(descriptor)
        watching.remove(descriptor)
        os.close(descriptor)
try:
    content = (root / 'cgroup.events').read_text()
    if 'populated 0' not in content:
        raise RuntimeError('auth descendant survived owned members')
except FileNotFoundError:
    pass
print('empty', flush=True)
