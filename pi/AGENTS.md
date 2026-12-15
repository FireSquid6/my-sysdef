# Global instructions

- When working on a desktop or mobile application on Linux, load the `adm` skill and use adm by default for app launches, screenshots, and interactions when runtime testing is needed. Other testing approaches, including the human desktop, are allowed when appropriate and authorized by the user. Follow the skill's emulator/device limitations rather than treating a Linux preview as native mobile verification.

- Prefer Nix for user applications, development tools and the desktop runtime. On kotoko and deisslaptop, add packages to the shared `nix/packages/workstation-packages.nix` in the configuration checkout and update with `nix-update.sh`; do not default to pacman, AUR, global npm/Bun installs or mutable application installers. Host kernel/drivers, PAM/login/security integration and privileged system services remain distribution-owned unless explicitly migrated. Preserve a native fallback until a Nix replacement has been validated.

- Pin Git-backed package and Nix flake inputs to their upstream GitHub repositories and lock the revision. Never pin shared dependencies to a local checkout, including paths under `~/source` or `git+file:` URLs.

- Install project-specific dependencies and development tools in the project's local Nix flake/dev shell first, rather than adding them to the global sysdef configuration. Only add them globally when they are genuinely shared workstation tools or the user explicitly requests a global installation.
- Do not write flaky, time-dependent tests. Use fake clocks, mocked timers, or explicit synchronization instead of real-time sleeps or assertions that operations finish within wall-clock deadlines. Tests must remain deterministic under slow or heavily loaded CI/build environments.
- When no language or runtime is specified, default to TypeScript with Bun. Follow an existing project's language and tooling conventions unless asked to change them.
- If a required tool is missing and you cannot install it, stop immediately and report the blocker to the user. Explain which tool is needed and why you cannot install it; do not silently skip the blocked work or substitute an unverified workaround.
- Prefer stable, maintained existing libraries over building equivalent functionality yourself. Follow the project's dependency conventions and use custom code when no suitable library fits.

## Herdr agents

- Work directly by default. When delegating, load the `herdr-orchestration` skill and use Herdr rather than Pi subagent or workflow tools. Use a background Herdr child in the current checkout unless the task requires another branch. For a different branch, use the skill's worktree and workspace workflow.
- When starting a new task, name your own Herdr tab `pi-<task>`: use one or two short lowercase words, joined with a hyphen (for example `pi-fix-tests`). Match `$HC_TERMINAL_ID` to the terminal in `herdr-app ls` and rename that exact tab ID. Do not rename the focused tab by assumption. If you have no tab (a background child) or cannot verify its ID, skip the rename; the delegator gives a background child its `pi-<task>` terminal name at launch.
