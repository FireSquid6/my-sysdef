"""Trusted host subprocess limits; never a sandbox command or request entrypoint."""
import os
import resource
import sys

if len(sys.argv) < 2 or not os.path.isabs(sys.argv[1]):
    raise SystemExit("Absolute trusted executable required")
resource.setrlimit(resource.RLIMIT_FSIZE, (32 * 1024 * 1024, 32 * 1024 * 1024))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
os.execve(sys.argv[1], sys.argv[1:], os.environ)
