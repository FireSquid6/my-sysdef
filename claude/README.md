# Claude Code configuration

Home Manager's `personal.agents.claude.enable` links settings, rules, agents,
skills, and output styles into `~/.claude`. For an override, configure home-relative
`personal.paths.claude`; Home Manager exports matching `CLAUDE_CONFIG_DIR`.
Follow the [migration guide](../docs/nix-migration.md) to preview/adopt conflicts
and switch explicitly. The historical `modules/claude.ts` writer is retired.

Only these configuration entries are linked, not the whole Claude directory.
Credentials, history, sessions, caches, installed plugins, and `~/.claude.json`
stay local. Install Claude Code separately.

The shared engineering guide (`pi/AGENTS.md`) loads through
`rules/engineering.md` without replacing a personal `CLAUDE.md`. Every vendored
skill in `pi/skills` is linked from `claude/skills`. Pi-specific workflows may still
require Pi tools. Work directly by default; use Claude's native subagents when delegating.

The notification hook requires `jq` and `notify-send` on Linux or
`terminal-notifier` on macOS. Review these dependencies on other machines, and
never put secrets in shared settings or extensions.
