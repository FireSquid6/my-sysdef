# pi-chat on the workstation

Pi Chat's upstream flake owns the build recipe, dependency hash, and package checks. This flake exposes the upstream package as `.#pi-chat` and includes it in the shared workstation inventory.

The `pi-chat` flake input pins a committed revision of [FireSquid6/pi-chat](https://github.com/FireSquid6/pi-chat) on `main`. No local checkout is required, but Git must have credentials with access to the repository:

```sh
nix flake update pi-chat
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

## Herdr MCP

Run one bridge on the Pi Chat host. It uses the same Herdr Core as the desktop and reaches machines already registered in `hc machine ls`; there is nothing to install on peers. The bridge binds only to loopback, requires a bearer token, and is **not** routed through Tailscale Serve. Use a personal Pi Chat connection, not a global one.

On the Pi Chat host, with this checkout at `~/sysdef` and workstation Nix `bun` and `hc` installed:

```sh
cd ~/sysdef
bun install --frozen-lockfile
install -d -m 700 ~/.config/herdr-mcp
(umask 077; set -o noclobber; openssl rand -hex 32 > ~/.config/herdr-mcp/token)
install -D -m 644 herdr/herdr-mcp.service ~/.config/systemd/user/herdr-mcp.service
systemctl --user daemon-reload
systemctl --user enable --now herdr-mcp.service
```

Keep the existing token on reinstall. In Pi Chat on the web, open **Customization → MCPs** and add a personal Streamable HTTP connection named `Herdr`:

- URL: `http://127.0.0.1:4511/mcp`
- Header: `Authorization: Bearer <contents of ~/.config/herdr-mcp/token>`

Test the connection and enable it in the task that should use it. Pi Chat's server connects to loopback, not the phone or browser. Don't paste the token into a conversation.

`list_machines` discovers Herdr peers. `list_terminals` shows all live terminals and `read_terminal` can read any terminal by ID on the local host or a connected Herdr peer. No per-terminal labels are required. `send_message` submits one line to a foreground Pi agent only when Herdr reports it as `idle` (`done` is not accepted). There are no shell, launch, or kill tools. Terminal output can contain secrets, and agent actions triggered by a message are outside Pi Chat's sandbox. Enable the connection only in tasks you trust with fleet-wide terminal access. Disable or disconnect it in Pi Chat to revoke task access. If a send fails or times out, inspect the terminal before trying again.

```sh
systemctl --user status herdr-mcp.service
journalctl --user -u herdr-mcp.service
```

## Verification

- The Nix package built with pinned Bun 1.4.4, including the project's typecheck/build command and installed CLI checks (the source guide's older baseline is Bun 1.3.3).
- Shared desktop and both workstation contract builds passed; kotoko's bundle was installed using `./nix-update.sh --no-refresh`.
- The user unit passed `systemd-analyze --user verify` and is enabled/running. The backend listens only on loopback.
- HTTPS administrator login, secure HTTP-only session cookie, authenticated health, administrator database/execution health, and logout passed. Execution reports its auth path configured; no provider request was submitted.
- The HTTPS sign-in page rendered in Chromium in an isolated adm workspace; evidence is `/tmp/pi-chat-login.png`. The temporary browser workspace was destroyed after inspection.

Host Nix sandboxing and bubblewrap namespaces were checked before activation. This service runs as the desktop user, not a dedicated service identity. pi-chat is a trusted-family service, not hostile multi-tenant isolation; agent network access is unrestricted. See [the upstream deployment guide](https://github.com/FireSquid6/pi-chat/blob/main/docs/deployment.md) for operational and security limits. Browser login/HTTP health do not prove real-provider calls, document quality, or complete product acceptance.
