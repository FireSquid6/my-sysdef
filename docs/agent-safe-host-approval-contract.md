# Host approval surface contract (integration decision)

Owner: t8t within its original `scripts/agent-safe/host-ui/` scope. t88 composes
this bridge with the authorization session and t6b's authority APIs. Packaging
only generates the static entrypoint; it does not implement policy/orchestration.
Concrete runtime factory is `host-ui/runtime.ts`, not an unassigned root file.

`agent-safe approvals` must work from a separate host terminal. A design that
requires knowing that terminal's PID before it starts is insufficient.

- Supervisor creates a private mode-0700 registry/control directory outside all
  sandbox grants and a mode-0600 host Unix socket. Registry entries and private
  per-session random capability tokens are never mounted, inherited or logged.
- Host CLI obtains the capability from that private host registry, not command
  flags or environment overrides. A request binds authorization-session ID,
  request ID and its fixed preview/target. Different sessions use different
  capabilities. Session close revokes/removes them; stale sockets never authorize.
- Server validates kernel SO_PEERCRED UID and the private capability before
  accepting host verbs. Pin the actual connecting PID with pidfd if needed;
  never trust a PID supplied in wire data. Root-owned immutable packaged CLI
  identity checks can strengthen this, but do not invent a pre-known UI PID.
- Same-user code already holding unrestricted HOST permissions is outside the
  threat model. The sandbox cannot read the registry, connect pathname Unix
  sockets, inherit an approval socket, or approve over its request-only pipes.
  Anonymous STREAM socketpairs used by native tools do not provide a connection
  to the host socket. Private capability + kernel peer binding must be tested
  against forged/replayed/cross-session requests, not replaced with same-UID-only
  approval of arbitrary wire requests.
- Expose only typed list/preview/decision/list-grant/revoke operations from the
  trusted authority, never generic host commands, paths to open or raw gh.
  Request channels expose only submit/status/take and cannot register as a UI.
- Terminal renderer escapes controls, shows full exact scope/reason/duration and
  disclosure warning; cancellation, EOF, expiry and channel errors deny. Native
  client approval prompts are not host approval messages.
- Supervisor ticks authority deadlines even if no UI is open. Use injected
  clock/scheduler callbacks for deterministic expiry tests and remove timers on
  close. No real sleeps/deadline assertions in unit tests.

All fixture tests use isolated homes/registry roots and fake credentials. No real
host configuration, login or production services may be changed for development.
