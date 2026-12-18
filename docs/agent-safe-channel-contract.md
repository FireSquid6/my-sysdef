# Linux guest channel contract (manager decision)

Final coordination decision: **three separate anonymous pipe pairs**, not a
shared model/request pipe. Model streaming, small filesystem requests and larger
GitHub/Git packets have different framing/limits and independent response queues. No host Unix socket
FD is inherited into the sandbox. All guest helpers remain in the agent cgroup.

1. Model lane: `relay:true`, guest `AGENT_SAFE_RELAY_READ_FD` /
   `AGENT_SAFE_RELAY_WRITE_FD`; host `relayRequests` / async `relayResponse`.
   Auth owns its fixed operation HTTP framing, TLS origin/path/model policy.
2. Access lane: `access:true`, guest `AGENT_SAFE_ACCESS_READ_FD` /
   `AGENT_SAFE_ACCESS_WRITE_FD`; host `accessRequests` / async `accessResponse`.
   Approvals owns its bounded request/status/take protocol, host request surface,
   and private in-namespace loopback relay. This is never an approval interface;
   its small filesystem request limit is not widened to carry Git packs.
3. GitHub lane: `github:true`, guest `AGENT_SAFE_GITHUB_READ_FD` /
   `AGENT_SAFE_GITHUB_WRITE_FD`; host `githubRequests` / async `githubResponse`.
   The dedicated typed GitHub broker owns its 12 MiB request limit, repository/
   account/ref policy and namespace loopback endpoint. No arbitrary command,
   authentication, host server or approval-decision forwarding is permitted.

The trusted guest bootstrap gets these pipe descriptors, starts the enabled local
services, then ensures **all six** are closed in the native client, which receives
only stdio. It passes
only the request-only loopback URL and session ID through normal environment to
the client/Bash/request_access. Raw pipe handles do not survive to native tools.
The normal shell helper must work despite Node/Bun closing inherited extra FDs.

Owner assignments:

- Completed t6b: request-only approvals modules and FIFO/loopback helper.
- t6d: guest-only GitHub relay and typed bounded host service.
- t68: auth bootstrap/model relay and optional access/GitHub descriptor wiring;
  no widening of model endpoints to generic dispatch.
- t88: session integration and actual cross-boundary client acceptance.
- t89: minimal immutable guest helper packaging and rooted runtime closure.
- t8t: host CLI/registry/controller integration.
- Parent: Linux worker/runner/isolation, independent verification and commits.

The backend's actual 128 KiB GitHub round trip verifies distinct pipe objects,
no model/filesystem cross-lane bytes and closure before a native descendant.
This is transport evidence, not completed three-client GitHub acceptance. Host
policy remains authoritative even if a same-namespace process inspects its
bootstrap parent; raw descriptor noninheritance is not a secrecy claim.

This file settles previously crossed asynchronous messages. Do not implement a
same-model-pipe `/agent-safe/access` extension. Amend only after manager agreement.
