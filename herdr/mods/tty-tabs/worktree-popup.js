import { closeOverlay, exec, notify, openOverlay, spaces } from "herdr";

async function core(args, timeout) {
  const result = await exec("hc", ["--json", ...args], { timeout });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || `hc ${args[0]} failed`);
  return JSON.parse(result.stdout);
}

async function waitForExit(terminal) {
  for (;;) {
    const result = await core(["wait", terminal, "--timeout", "180"], 195_000);
    if (result.ended) return result;
    if (result.reason !== "timeout") throw new Error(`Could not wait for worktree.ts: ${result.reason}`);
  }
}

export class WorktreePopup {
  open(cx) {
    if (this.busy) return;
    const space = spaces().find(item => item.active);
    if (!space?.folder) {
      notify({ title: "Select a workspace with a project folder first", level: "warning" });
      return;
    }
    this.busy = true;
    cx.spawn(async () => {
      try { await this.run(space.folder, space.machine ?? ""); }
      catch (error) { notify({ title: "Could not open worktree", body: String(error), level: "error" }); }
      finally { this.busy = false; }
    });
  }

  async run(folder, machine) {
    const args = ["run", "--bg", "--no-parent", "--no-notify", "--cwd", folder,
      "--label", "sysdef.worktree.popup=1"];
    if (machine) args.push("--on", machine);
    // GUI cores can inherit SCRIPTS_DIR without the interactive shell's PATH.
    const launch = 'if command -v worktree.ts >/dev/null; then exec worktree.ts --herdr; fi; '
      + 'exec "${SCRIPTS_DIR:?worktree.ts is not on PATH and SCRIPTS_DIR is unset}/worktree.ts" --herdr';
    const { address: terminal } = await core([...args, "--", "sh", "-c", launch]);
    if (!terminal) throw new Error("Herdr Core did not return a worktree terminal address");
    const overlay = openOverlay({ kind: "dialog", modal: true, frame: "none", width: 0.75, height: 0.7,
      layout: { id: "worktree-run", type: "column", background: "background", terminal_padding: [8, 10],
        children: [
          { id: "worktree-title", type: "block", size: { px: 32 },
            content: { mod: "tty-worktree-terminal", props: { terminal, folder } } },
          { id: "worktree-shell", type: "block", content: { terminal } },
        ] } });
    let project, ended = false;
    try {
      const result = await waitForExit(terminal);
      ended = true;
      if (result.exit_code === 130 || result.signal) return;
      if (result.exit_code !== 0) {
        throw new Error(`worktree.ts exited with code ${result.exit_code}. Run it in a terminal for details.`);
      }
      const target = (await core(["get", terminal])).labels?.["sysdef.worktree"];
      if (typeof target !== "string" || !target.startsWith("/")) {
        throw new Error("Worktree finished but did not report an absolute path");
      }
      project = { folder: target, machine };
    } finally {
      closeOverlay(overlay);
      if (ended) {
        try { await core(["rm", terminal]); }
        catch (error) {
          notify({ title: "Could not remove finished worktree terminal", body: String(error), level: "warning" });
        }
      }
    }
    openOverlay({ mod: "source-picker", kind: "dialog", frame: "none",
      width: 560, height: 540, props: { project } });
  }
}
