# agent-safe Linux delivery checkpoints

Manager: current sysdef agent. Scope: complete Linux steps 1–8; native macOS
remains disabled and documented separately. Each step needs independent manager
verification, then a scoped commit and push. Never count stubs, mocked security
checks, shell-only client tests or unsupported auth substitutions as completion.

Existing work: policy inspector, fail-closed CLI, sample config and Nix policy
check. Unrelated `hermes/config.yaml` changes are excluded from all commits.

| Step | Status | Required evidence |
| --- | --- | --- |
| 1. Pinned official clients and profile closures | Verified; commit/push pending | Build locked artifacts, root exact runtime closure, audit executables including transitive gh, profile-switch tests |
| 2. Linux isolation | In progress | Actual namespace probes: filesystem modes, symlinks/traversal, nested mounts, Unix sockets/alternate syscalls, sanitized environment, private PTY, no privilege escalation |
| 3. Resources/lifecycle | In progress | Verify cgroup settings before execution; aggregate quota/memory/tasks and zero swap; cleanup kills all descendants on every exit/restart/failure |
| 4. Native auth and restricted model networking | In progress | Existing provider auth/refresh works inside and outside; no broad host-state import or unrestricted proxy; actual streamed mock protocol tests |
| 5. Three real client adapters | In progress | Real Pi/Claude/OpenCode start, streamed tool round trips, malicious discovery sentinels, exact known conversation resume with decoy |
| 6. Host-only approvals | In progress | Race-safe pinned targets, denial/expiry/replay, one-time UTF-8 regular-file read ≤1 MiB, exact grants/restarts, no inherited authorization |
| 7. Scoped GitHub/Git | In progress | Existing host credentials only in bounded broker; exact repo/ref/workflow/default-branch policies; all approval durations/revoke; mock suite + opt-in live smoke |
| 8. Full Linux acceptance | Pending | Each pinned client passes common acceptance through native file and shell tools; operator docs; actionable doctor; no security bypass/fallback |

Commit/push receipts and exact verification commands/results will be appended at
each completed gate. If a required capability fails, record reproducible evidence
and the needed operator action; do not mark later dependent steps complete.

## Step 1 verification

Manager reviewed official source URLs/hashes, Nix definitions, resolver and audit
code, independently executed all three pinned binaries, and verified pinned
host Python imports plus gh/Git/OpenSSL versions. Ran:

```sh
AGENT_SAFE_TEST_RESOLVER=/nix/store/aab2axjqabj74hyavp8f6gs0kxy7cnj2-agent-safe/bin/agent-safe-resolve \
  bun test --timeout 0 test/agent-safe-packages.test.ts test/agent-safe.test.ts test/sandbox.test.ts
```

Result: 56 tests / 207 assertions passed, including real Nix profile builds,
exact closure readback, registered session GC roots and executable-audit denial.
The first attempt hit Bun's default five-second test timeout; `--timeout 0`
disables that harness limit without adding wall-clock assertions. Artifact builds
and Nix checks also passed (details in `agent-safe-packages.md`). aarch64 is only
declared/evaluated; native runtime validation is x86_64-linux only. Subagent t66
was collected and closed. No authentication or sandbox acceptance is implied by
this package checkpoint.
