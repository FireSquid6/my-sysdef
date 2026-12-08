# pi-chat on the workstation

`nix/packages/pi-chat/default.nix` builds the compiled Bun server/site/worker executable. `.#pi-chat` is also included in the shared workstation inventory. Dependencies are fetched separately with a fixed hash; the sandboxed build runs `bun run check` and checks the installed CLI outside the source tree.

The `pi-chat` flake input pins a committed revision of `~/source/pi-chat` (currently its `mobile-app` branch). Ignored `node_modules`, build output, and private state are not packaged. Updating requires that local Git checkout, just as the local `adm` input requires its source checkout:

```sh
nix flake update pi-chat
# If bun.lock changed, update the nodeModules outputHash in the recipe too.
nix build .#pi-chat
./nix-update.sh --no-refresh
systemctl --user restart pi-chat.service
```

## Activated on kotoko

- URL: **https://desktop.trex-city.ts.net/** (tailnet only).
- Backend: `127.0.0.1:4510`; Tailscale Serve terminates HTTPS. No Funnel.
- User service: `~/.config/systemd/user/pi-chat.service`, enabled at login/user-manager startup. Existing lingering keeps the user manager running after logout.
- Executable: `~/.nix-profile/bin/pi-chat`, from the workstation Nix bundle.
- Private durable state: `~/.local/share/pi-chat`; do not delete it to reset/restart the service.
- Explicit existing provider auth: `~/.pi/agent/auth.json`. No credentials are copied into the package or workers.
- Initial administrator: `admin@pi-chat.local`. Generated password: `~/.local/state/pi-chat/admin-password` (owner-readable only; not in Git or the Nix store). Keep this secret and remove the file after recording it in a password manager.

```sh
systemctl --user status pi-chat.service
journalctl --user -u pi-chat.service
systemctl --user restart pi-chat.service
pi-chat joincode create --data-dir "$HOME/.local/share/pi-chat"
```

The user unit is machine-local operator configuration, based on the source checkout's `examples/pi-chat.service`; it is not enabled on other workstations by installing the package. It deliberately does not add restrictions that would hide the existing auth/Nix profiles or break distribution bubblewrap. The Nix wrapper supplies Nix and preserves the host's bubblewrap ahead of its Nix fallback.

## Verification

- The Nix package built with pinned Bun 1.4.4, including the project's typecheck/build command and installed CLI checks (the source guide's older baseline is Bun 1.3.3).
- Shared desktop and both workstation contract builds passed; kotoko's bundle was installed using `./nix-update.sh --no-refresh`.
- The user unit passed `systemd-analyze --user verify` and is enabled/running. The backend listens only on loopback.
- HTTPS administrator login, secure HTTP-only session cookie, authenticated health, administrator database/execution health, and logout passed. Execution reports its auth path configured; no provider request was submitted.
- The HTTPS sign-in page rendered in Chromium in an isolated adm workspace; evidence is `/tmp/pi-chat-login.png`. The temporary browser workspace was destroyed after inspection.

Host Nix sandboxing and bubblewrap namespaces were checked before activation. This service runs as the desktop user, not a dedicated service identity. pi-chat is a trusted-family service, not hostile multi-tenant isolation; agent network access is unrestricted. See `~/source/pi-chat/docs/deployment.md` for operational and security limits. Browser login/HTTP health do not prove real-provider calls, document quality, or complete product acceptance.
