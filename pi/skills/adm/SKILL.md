---
name: adm
description: Default testing guidance when working on a desktop or mobile application on Linux, including implementation, debugging, UI changes, and testing. Prefer Agent Desktop Manager (adm) for isolated Wayland app launches, screenshots, mouse/keyboard interactions, and cleanup; explain platform limits for mobile targets.
compatibility: Linux with adm installed; native viewer additionally requires DISPLAY/XWayland.
---

# Agent Desktop Manager

Load this skill for **desktop or mobile application work on Linux**, even when
the current change does not need a GUI run. Prefer adm by default, not as a hard
requirement. Other approaches, including the human desktop, are allowed when
appropriate and authorized by the user. Loading the skill alone does not grant
that authorization or permission to install tools or launch unrelated apps.
For code-only work, say when runtime testing was not needed.

## Check the environment

- Read the project's instructions and its existing build/run/test commands.
- Run `uname -s`, `command -v adm`, `adm --version`, and `adm --help`.
  Consult subcommand help for unfamiliar options; the installed CLI is authoritative.
- If adm is missing, follow the host's Nix policy. In sysdef, use the shared
  `nix/packages/workstation-packages.nix` inventory and `nix-update.sh`, not a
  mutable global installer. The Nix adm package wraps its runtime tools.
  Keep project-specific application dependencies in the project's Nix dev shell.
- Resolve the app's executable with `command -v` or its documented project
  launch command **before creating a workspace**. Verify any absolute path;
  don't guess installation paths. If only a cached development build is
  available, disclose that before using it rather than silently substituting it.
- When the user wants to view the session, check the caller's `DISPLAY` and
  available X11/XWayland viewer prerequisites before creating it. A set `DISPLAY`
  alone does not prove the viewer can connect. If viewing is unavailable, explain
  that the app can still run in adm and that `adm view ID` must be run from a
  desktop terminal; report app readiness and viewer success separately.
- If a needed tool cannot be installed, report the blocker and discuss an
  alternative. Don't silently switch to the human session without authorization.

## Own one isolated workspace

1. Run `adm create`. Parse the returned JSON and retain both `id` and `directory`.
   Give each agent its own new workspace; don't borrow an existing session.
2. Launch the app through `adm exec ID COMMAND ARG...`. Use absolute paths: the
   workspace has a private HOME, XDG directories, D-Bus, display, and working
   directory, not the project's normal shell environment. For example:
   ```sh
   adm exec "$id" sh -c 'cd /absolute/project && exec nix develop --command bun run dev'
   ```
   Adapt to the project's actual command. Use argument arrays in code, not shell
   interpolation of session IDs, paths, or typed text. Use a shell only when
   shell semantics are needed, with properly quoted arguments.
3. **exec returns a launch PID, not app readiness, completion, or test success.**
   Wait for the app's explicit readiness signal before taking actions. Collect
   actual test completion/exit status through explicit synchronization (for
   example a pipe or application IPC); do not treat adm's exit 0 as a test pass.
   No arbitrary sleeps or wall-clock assertions. Inspect `apps.log` and
   `compositor.log` in the returned directory for failures.
4. Inspect, interact, and verify:
   ```sh
   adm screenshot "$id" /absolute/artifacts/before.png
   adm click "$id" 320 240
   adm type "$id" 'literal text'
   adm key "$id" ctrl+a
   adm key "$id" Return
   adm screenshot "$id" /absolute/artifacts/after.png
   ```
   Read the screenshot with the image-capable read tool before claiming visual
   correctness. Verify the visible result after interaction, not just CLI success.
   The display is 1280×720 at scale 1; click coordinates are screenshot pixels
   from the top-left. Optional click buttons: `left`, `middle`, `right`.
   Typing and keys target the focused window: click the intended control first.
   Keys use XKB keysyms (`Return`, `Escape`, `a`) and modifiers
   `ctrl`, `alt`, `shift`, `logo`. Text is literal, not shell code.
5. Save needed screenshots/logs outside the workspace. In `finally` or a shell
   cleanup trap, run `adm destroy ID` for **only the workspace you created**.
   Destroy forcibly stops its processes and deletes all workspace state/logs.
   Leave a session running only when explicitly requested, and report its ID.

`adm list` returns a JSON array with `id`, `directory`, `width`, `height`, and
`status` (`running`, `stopped`, `incomplete`), plus `error` for failures. Use it for
diagnosis, never as permission to destroy another agent's workspace. Don't
manually remove locks unless you have confirmed no operation is still running.

## Human viewing and platform limits

- `adm view ID` opens a **read-only window on the caller's desktop**; use it when
  the user asks to view a workspace, not as an automatic test step. It needs
  DISPLAY/XWayland and uses a private Unix socket, not a TCP VNC port. Closing
  the viewer preserves the workspace. On sysdef, Super+Shift+O opens the picker.
- Headless Sway is suitable for compatible Linux Wayland app builds and mobile
  apps' Linux/desktop previews. adm is **not an Android/iOS emulator**: guest
  screenshots, touch, sensors, and native-device behavior require the project's
  emulator/device tooling. An emulator window may run inside adm if supported,
  but adm input is desktop input, not a guest automation API. Linux previews do
  not prove native mobile behavior; iOS runtime testing needs an appropriate host.
- Sway does not reproduce Hyprland IPC, compositor-specific shell integrations,
  real monitors, hardware/GPU behavior, or all scaling conditions. Report those
  gaps instead of claiming full platform coverage. When another test environment
  is more appropriate, use it with the user's authorization and report the switch.
- This is **display isolation, not a security sandbox**. Apps run as your user
  with filesystem/network access. Don't run untrusted code or expose secrets.
  Avoid global input tools such as ydotool. Token-stripping/privilege-changing
  processes can escape adm's inherited-token cleanup; report remaining processes
  rather than indiscriminately killing same-user apps.

Report the commands/checks actually run, screenshot evidence, cleanup status,
and anything not tested. Never infer success from a launch PID or a viewer opening.
