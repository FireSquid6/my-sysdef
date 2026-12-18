"""Step 3: readback gate, executed inside the transient service before Bubblewrap."""
import os
import pathlib
import re
from isolation import EnforcementError

DEFAULT_LIMITS = {'cpu_quota_percent': 200, 'memory_max': '4G',
                  'memory_swap_max': '0', 'tasks_max': 256}


def memory_bytes(value):
    match = re.fullmatch(r'(0|[1-9][0-9]*)([KMGT]?)', str(value))
    if not match:
        raise EnforcementError('invalid hard memory limit')
    return int(match[1]) * 1024 ** (' KMGT'.index(match[2]) if match[2] else 0)


def validate_limits(limits):
    if set(limits) != set(DEFAULT_LIMITS):
        raise EnforcementError('all four hard limits are required')
    for name in ['cpu_quota_percent', 'tasks_max']:
        if type(limits[name]) is not int or limits[name] <= 0:
            raise EnforcementError(f'invalid {name}')
    if memory_bytes(limits['memory_max']) <= 0:
        raise EnforcementError('positive finite memory required')
    memory_bytes(limits['memory_swap_max'])


def current_cgroup():
    lines = pathlib.Path('/proc/self/cgroup').read_text().splitlines()
    unified = [line[3:] for line in lines if line.startswith('0::/')]
    if len(unified) != 1 or '..' in pathlib.PurePosixPath(unified[0]).parts:
        raise EnforcementError('cgroup v2 membership unavailable')
    return pathlib.Path('/sys/fs/cgroup') / unified[0].lstrip('/')


def verify_effective(limits, expected_unit):
    validate_limits(limits)
    root = current_cgroup()
    if root.name != expected_unit or not expected_unit.startswith('agent-safe-'):
        raise EnforcementError('worker is not in its dedicated transient service')
    try:
        effective = {name: (root / name).read_text().strip() for name in
                     ['cpu.max', 'memory.max', 'memory.swap.max', 'pids.max']}
        quota, period = effective['cpu.max'].split()
        if quota == 'max' or int(quota) * 100 != limits['cpu_quota_percent'] * int(period):
            raise EnforcementError('effective CPU quota differs from requested limit')
        expected = {'memory.max': memory_bytes(limits['memory_max']),
                    'memory.swap.max': memory_bytes(limits['memory_swap_max']), 'pids.max': limits['tasks_max']}
        if any(effective[name] != str(value) for name, value in expected.items()):
            raise EnforcementError('effective memory/swap/tasks limits differ from requested limits')
        if os.getpid() not in [int(pid) for pid in (root / 'cgroup.procs').read_text().split()]:
            raise EnforcementError('worker membership changed during verification')
    except (OSError, ValueError) as error:
        raise EnforcementError(f'cannot verify cgroup hard limits: {error}') from error
    return {'path': str(root), **effective}
