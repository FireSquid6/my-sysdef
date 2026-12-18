# Linux boundary and hard-resource runner

This is the shared backend, **not a released client sandbox**. No authentication,
adapter, model request, approval UI or GitHub handler is implemented here.
Only Linux x86_64 is supported; other architectures fail closed.

## Host prerequisites and real capability evidence

Initial probes on this host found:

- `/usr/bin/bwrap` 0.11.1 successfully creates the required empty boundary with
  explicit `--unshare-all --unshare-user --disable-userns
--assert-userns-disabled`. Raw `unshare --user --map-root-user` fails writing
  `uid_map`; this is not equivalent to the working Bubblewrap invocation.
- The inherited Herdr service initially advertised only memory/pids controllers,
  with no `cpu.max`. **That is not a system-wide CPU delegation blocker.**
- A new bounded transient `systemd-run --user` service with `CPUQuota=200%`,
  `MemoryMax=4G`, `MemorySwapMax=0`, `TasksMax=256` succeeds. The actual process
  reads `cpu.max=200000 100000`, `memory.max=4294967296`,
  `memory.swap.max=0`, `pids.max=256` in its own service cgroup.
- Bun/Nix are installed but absent from the initial PATH:
  `/home/firesquid/.nix-profile/bin/bun`,
  `/nix/var/nix/profiles/default/bin/nix-store`.

No host permission/configuration changes or persistent units were made. All
service integration uses uniquely named `agent-safe-*.service` transient units,
`KillMode=control-group`, `SendSIGKILL=yes`, bounded stop escalation and collect.
Never enable a fallback when namespaces, seccomp, systemd or effective controllers
are unavailable. `ulimit` is not an alternative.

## Step 2: filesystem, process and socket boundary

Files: `scripts/agent-safe/linux/isolation.py`, `worker.py`, native adversarial
fixture `probe.c`; independent tests `test/agent-safe-linux.test.ts`.

The boundary starts with Bubblewrap's empty root, unshares PID/IPC/network/mount/
user/UTS/cgroup namespaces, creates minimal proc/dev, private HOME/tmp and an
isolated controlling PTY. It drops all capabilities and requires further user
namespace creation to be disabled. Guest environment is constructed from scratch;
only explicitly passed descriptor sources/filter and approved anonymous relay
pipes survive host spawning. Bubblewrap consumes mount/filter descriptors before
untrusted execution. No host executable trees, runtime sockets, Nix daemon or
whole-store mount is added.

The trusted caller supplies a **complete audited, GC-rooted selected closure**;
only those individual canonical `/nix/store/HASH-NAME` roots are mounted RO.
Both directory and regular-file store objects are supported. Closure resolution,
root lifetime and transitive executable auditing are step 1 responsibilities.
The binary must be in that closure, and PATH is an explicit list of directories
inside it, not host PATH. Canonical RO/RW policy grants mount directly at their
canonical absolute locations. Writes/deletions persist and can fill host disks.
Grant overlap, special files, reserved host trees, private control state and nested
host mounts are rejected. All source components are pinned with `openat2` using
`RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS` and `O_PATH`, then mounted with
`--bind-fd`/`--ro-bind-fd`. Path replacement after pinning cannot swap the mounted
inode. RO binds are recursive; nested host mounts are rejected instead of exposing
an accidentally writable or privileged subtree. The trusted host's privileged
mount administration is not an adversarial principal; do not interpret the
mountinfo check as protection against a hostile root changing mounts concurrently.

The x86_64 seccomp policy denies creation of AF_UNIX sockets and socketpairs,
non-INET domains, all io_uring paths, foreign/i386/x32 ABIs, namespace-creating
clone flags, unshare/setns, mount APIs, handle opens, ptrace/process-memory access,
pidfd_getfd, BPF and keyring access. clone3 returns ENOSYS for an inspectable clone
fallback. The invariant is **no inherited host socket FD and no way to create a
new AF_UNIX socket**, not merely network namespace isolation. Descendants retain
the filter. INET/INET6 socket calls work only in the disconnected network
namespace: actual loopback is UP; proc routing shows no non-loopback routes.
There is no host/LAN/Internet route. New host sockets must never be added as an
exception. A trusted model relay may use explicit anonymous pipes instead.

Independent verification:

```sh
/home/firesquid/.nix-profile/bin/bun test test/agent-safe-linux.test.ts --timeout 120000
```

Actual probes cover RO/RW persistence, traversal and symlink escapes, visible
host socket inside a grant, libc/direct socket calls across fork descendants,
namespace/privilege syscalls, actual i386/x32 SIGSYS, namespace identities,
capability/no-new-privs status, selected-store-only mounts, sanitized environment
and descriptors, private HOME/tmp/PTY, real loopback connectivity, an actual
nested bind mount in a disposable outer namespace, source rename/replacement and
fail-closed missing enforcement. No sleep or wall-clock completion assertion is
used. The isolation-only Python fixture entry point exists solely to prove step 2
independently; it is **never exposed by runLinux or the CLI**.

## Step 3: resources and whole-scope lifecycle

Files: `scripts/agent-safe/linux/cgroups.py`, `runner.ts` and the worker's resource
readback gate; independent tests `test/agent-safe-resources.test.ts`.

`runLinux` always starts a dedicated transient user service. Before creating the
boundary or executing any untrusted argv, its worker verifies its dedicated unit
membership and reads back all four actual cgroup v2 values. CPU quota must equal
the requested quota/period ratio exactly; memory/swap/tasks must match byte/count
values exactly. A missing controller, missing user manager, max/unlimited value,
wrong membership or mismatched effective value prevents execution. The default swap
limit is zero; an explicitly trusted finite nonnegative `memory_swap_max` override
is honored by both systemd and byte-exact readback, never silently replaced.

The service owns the worker, Bubblewrap, trusted bootstrap/relay and every guest
descendant, including setsid/double-fork children. The worker's stdin is a live
lease: supervisor EOF, interrupt or failed transport kills its isolated process
group; service teardown kills the entire cgroup. Normal exit, setup failure,
explicit stop and restart also tear down the whole service. Restart first stops
the stable unit derived from the private state path, including a previous
supervisor's orphaned scope. `OOMPolicy=continue` permits a bounded guest allocator
OOM to be observed; it does not change the hard memory/swap limit or cleanup.
Herdr terminal cleanup is not relied upon. No broker or production service is
implicitly outside this scope.

Independent verification:

```sh
/home/firesquid/.nix-profile/bin/bun test test/agent-safe-resources.test.ts --timeout 120000
```

Actual tests verify defaults before an executing guest handshake, reject a real
transient service's deliberately mismatched CPU readback, and force aggregate
pids denial, memory OOM kill and CPU throttling with smaller safe fixture limits
(25%,128MiB,zero swap,48 tasks). They inspect actual cgroup event counters and
empty/removed cgroups after exit/stop/lease loss/restart/interrupt with detached
children. Additional fixtures verify a finite swap override and a raw-mode256KiB
PTY paste/output larger than kernel buffers, with drain acknowledgements and no
truncation. The fixtures use pipes/PTY handshakes, bounded work and explicit service
completion, never real-time sleeps/deadline assertions. The runner's production
stop escalation and bootstrap socket timeout are bounded fail-closed operations,
not timing assumptions in tests.

Suggested manager commit boundaries: first the step 2 boundary/shared runner
prerequisite plus namespace tests; then step 3 readback/lifecycle verification and
resource acceptance file. The public shared runner never has a resource opt-out.
Approval descriptor plumbing below belongs to the later step 6 integration gate,
not proof that the approval product is complete.

## Shared TypeScript interface

Import `scripts/agent-safe/linux/runner.ts`:

```ts
const session = await runLinux(
  {
    grants: policy.grants, // already canonical policy grants
    closure: resolved.storePaths, // exact audited, rooted closure
    path: resolved.pathRoots,
    argv: [resolved.binary, ...trustedArgs],
    cwd: policy.cwd,
    state: privateCanonicalMode0700Dir,
    limits: policy.limits.linux_hard,
  },
  hostTools,
);
await session.enforced; // actual readback, not client readiness
// Drain session.process.stdout; await input(Uint8Array) backpressures its private PTY.
await session.exited;
// session.stop(), stopLinuxSession(state, hostTools): whole service teardown.
```

`HostTools` contains explicit absolute `python`, `bwrap`, `systemdRun`, `systemctl`
paths from the package's trusted `share/agent-safe/host-tools.json`. Host helpers
are not automatically added to the guest closure. Runtime Python needs standard
ctypes/pty/fcntl/threading modules. State must already exist, canonical,
user-owned0700 and outside every grant. No path-only approval is inferred.

Approved trusted-only additions (never copied from host env or client flags):

- `trustedState:true` binds only `state/config` RO to `/agent-safe/config`, and
  `state/data` RW to `/agent-safe/state`. Both sources must already be canonical,
  private0700 directories. The whole state directory, GC roots, approval sockets
  and control files stay hidden.
- `env` is an explicit adapter allowlist (Pi/Claude/OpenCode discovery controls,
  XDG paths, CA and fixed namespace-loopback HTTPS_PROXY). HOME override is only
  the readonly `/agent-safe/config/home`; host PATH and loader hook environment
  are not accepted. Host control subprocesses also use a constructed environment,
  not project loader, shell, Python or proxy overrides.
- `nativeConfigLocks:"pi"` creates a fresh private Pi configuration parent for
  native settings read-lock directories. Settings/models/prompts remain individual
  readonly mounts; the auth link is reconstructed from trusted input each launch.
  Extra files and replaced links cannot survive namespace restart.
- `nativeAuthViews` accepts at most one exact internal descriptor record:
  `{client,provider,source,destination,identity:{device,inode,filesystemType}}`.
  The host session must first validate the producer's branded authfs handle and
  match its client/provider/destination to the trusted auth plan. The backend pins
  the source with O_PATH and verifies private ownership/mode, dev/inode,
  FUSE magic and the exact `agent-safe-authfs` mount identity. Raw directories,
  generic FUSE mounts and overlaps with grants/runtime/control paths are refused.
  This is a mediated credential view, not an ordinary writable directory grant.
  Stop the whole guest scope before closing the authfs handle.
- `relay:true` gives a trusted bootstrap two anonymous pipe descriptors through
  `AGENT_SAFE_RELAY_READ_FD` (responses) and `AGENT_SAFE_RELAY_WRITE_FD` (requests).
  `session.relayRequests` is a backpressured byte stream;
  `await session.relayResponse(bytes)` serializes <=64KiB frames and waits for
  guest-pipe drain acknowledgements. The bootstrap must close both FDs before
  native client spawn; the actual test verifies this. Relay framing, endpoint
  policy and auth are external responsibilities. Its runtime must be in the
  audited guest closure, and it runs inside the same scope/namespace. No host
  Unix socket is inherited. Queue overflow/transport failure stops the scope.
- `access:true` creates a different anonymous pipe pair exposed through
  `AGENT_SAFE_ACCESS_READ_FD`/`AGENT_SAFE_ACCESS_WRITE_FD`, with
  `session.accessRequests`/`accessResponse`. Input/model/access acknowledgements
  have independent queues: a completely full model response pipe cannot block
  the access response needed by the native tool to proceed. Both channels remain
  request-only, with host-side policy validation; noninheritance is not a claim
  that same-namespace processes cannot inspect their bootstrap parent.
- `session.process.stderr` is a bounded presentation stream, never the raw
  private control wire. Model/access frames (including credentials/payloads) and
  acknowledgements are consumed internally. Unknown reserved frames are redacted.
  Do not forward or log a raw worker stderr stream.

## Step 6 descriptor handoff contract (integration pending)

`approvedGrants:[{path,mode,recursive}]` plus `approvalSession` requires retained
O_PATH descriptors, never path re-pinning. Await `session.bootstrap` for trusted
worker `{pid,unit}`; create the approval engine's one-shot transfer with this PID,
await its explicit listener-ready event, then call
`session.providePins({directory,token,session})`. The host-only receiver
`linux/pinned.py` validates a private0700 directory/socket0600, same-UID peer,
session/count/metadata, O_PATH regular/directory objects, exactly one FD per
SCM_RIGHTS packet, truncation/extra-packet denial and EOF. Nonrecursive directory
grants are rejected. The socket is closed before Bubblewrap starts; transferred
descriptors are mounted directly. The sender must additionally validate the
pinned target chain, worker PID/pidfd, single-use token, session and replay rules.
Transfer also requires the exact authoritative `restartPlan.requests` IDs in
order, after durable native results for every request have been verified; a new
concurrent approval invalidates that verified set. Approval authorization cannot
safely be converted to serialized canonical paths.

## Verification receipt / remaining gates

The final split actual suites passed **6 namespace +13 resource/lifecycle tests**,
**19/19,63 assertions**, including trusted config/pipe, finite swap override and
large-paste/output fixtures. Targeted strict TypeScript checking and
`git diff --check` passed. No `agent-safe-*.service` units remained loaded after
the final run. The approval owner independently passed the real persistent
`host.transferGrants -> linux/pinned.py.receive_grants` cross-module fixture:
original retained O_PATH inode, exact session/file-RO/nonrecursive metadata,
SCM_RIGHTS, EOF and held-inode content. It found/fixed this kernel's returned
`MSG_CMSG_CLOEXEC` EOF flag handling. This is not counted as an integrated
user-facing approval/restart feature. Reproduce the specific transfer test with:

```sh
APPROVALS_PYTHON=/nix/store/6434pdz2i2plxrd1kndl8cbpwwqx4h2x-python3-3.13.12-env/bin/python3 \
  /home/firesquid/.nix-profile/bin/bun test test/agent-safe-approvals.test.ts -t session-only
```

Codehygiene0.5.0 ran on runner/receiver; formatting diagnostics are advisory and
intentional observed-promise catches prevent unhandled rejections without hiding
exit/enforcement errors from callers. Version0.8.0 is available; no update made.

A later independent parent run passed **27 tests / 98 assertions**, including
actual branded FUSE mounting and filtered/validated refresh writes, native Pi
readonly-file/private-lock layout, response-pipe backpressure independence,
presentation-wire redaction, host environment sanitization and collected-unit
stop races. The authfs positive test requires explicit `AGENT_SAFE_TEST_AUTHFS`
and pinned systemd tools; it was enabled for that receipt. See
`agent-safe-progress.md` for later component and client integration checkpoints.

Still not claimed by this backend receipt: complete native authentication parity,
three-client product acceptance,
provider relay policy, live model calls, host GitHub transport, integrated approval
restart UI, non-x86 Linux or native macOS. Parent owns CLI integration and packaged
end-to-end acceptance. No commits/pushes or files outside delegated scope changed.
