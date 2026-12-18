# Native authentication contract (manager decision)

Existing authentication must keep working; API-key-only substitution is not
allowed. This does **not** authorize writable executable host configuration,
host command injection or substitution of a different account through credential
files. No acceptance of those poisoning risks has been requested or granted.

## Pi

Raw RW sharing of `auth.json` is NOT a production mount plan. Pi supports
command-valued credentials; a sandbox write could poison a future outside host
invocation. The implementation must mediate writes so only selected native OAuth
refresh fields can change, preserving the native credential type, unrelated
providers and all command/config fields. Logout/corruption warnings alone are
not sufficient. No raw-RW fallback.

The current proposed implementation is a maintained pyfuse3-based credential-only
view (t95). Native host and sandbox lock operations must resolve to the same
original canonical host lock, not two independent snapshots. The view stages and
validates complete writes before mutating the backing credential file. Schema
validation alone is insufficient: arbitrary well-shaped replacement tokens must
not change a future outside client's account. Production OAuth commits require a
single-use host refresh receipt. Before forwarding a refresh, the daemon must
match the submitted old token and, for Claude, its requested scopes to the current
selected source under the owned canonical native locks. Only the authoritative
response from the fixed verified
upstream may authorize replacement tokens/expiry; receipt acknowledgement must
precede releasing that response to the native client. Lock release, stale source,
failed refresh and replay invalidate the authorization. Model/tool input cannot
create a receipt. Inference strips caller authentication/account headers and uses
only the canonical selected binding, not a guest-chosen account. Literal stored
API keys use a strictly readonly selected view. A newly supplied Claude refresh-
token expiry may be created only from an authoritative native refresh TTL; absent
TTL retains the previous value/absence. No other config/command fields change.
Native client code/authentication remains unchanged. Actual host `/dev/fuse` and
root-owned setuid `/usr/bin/fusermount3` exist; no privileged setup was performed.
Feasibility and native refresh/denied-poisoning tests are required before enabling.
If this cannot meet the contract, report a blocked release rather than weakening
policy or assuming accepted risk. The setuid mount helper is distribution-owned
host security integration, not permission to execute agent code as root.

## Claude

A credential-only base containing `credentials/.credentials.json`, its current
lock and sibling `credentials.lock` can separate config/transcripts from auth.
The outside and inside secure-storage override must agree. Setup, if needed,
is explicit host-only maintenance with existing clients stopped, no new login or
silent migration. Writes require the same no-executable-config/no-unrelated-
credential-mutation and host-receipt guarantees. The observed current native
locks are `credentials/.oauth_refresh.lock`, sibling `credentials.lock`, and
`credentials/.storage-write.lock`; forwarding only two is insufficient for the
pinned client's atomic refresh. t68 owns preparation/inspection metadata and
native TLS proofs; t95 owns mediated view feasibility.

## OpenCode

Do not mount the host credential/session database or expose its host execution
service. t8d owns an official public-core host auth worker; crossprocess native
EffectFlock locking and public npm exports are confirmed source evidence, not
runtime completion. The worker must use the same native database/state/lock key,
fixed built-in provider registration, selected credential operations only, and
bounded host work. No raw endpoint, arbitrary plugin or host command passthrough.

## Integration ownership

- t68: auth prepare/inspect metadata, supported route/model policy, native TLS and
  refresh fixtures. A plan is not enforceable until its mediated view/worker exists.
- t95: actual mediated filesystem and fixture/native lock/write integrity tests.
- t8d: official OpenCode core worker and concurrency/provider evidence.
- t88: only validated mediated/worker plans may enable production session launch.
- t8t: root CLI/auth commands/doctor must refuse unsafe or unsupported native modes.
- t89: pinned host/guest packages, no raw host closure imported into the sandbox.

Fixtures may use fake tokens/keys solely for real client acceptance. They must
never be selectable as a production CLI fallback. Real credentials/config have
not been modified by this work. This file supersedes crossed earlier agent
messages proposing raw RW mounts or treating host command poisoning as accepted.
