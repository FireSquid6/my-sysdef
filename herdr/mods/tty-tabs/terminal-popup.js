import { closeOverlay, exec, focused, notify, openOverlay, spaces } from "herdr";

export async function core(args, timeout) {
  const result = await exec("hc", ["--json", ...args], { timeout });
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || `hc ${args[0]} failed`);
  return JSON.parse(result.stdout);
}

export async function waitForExit(terminal) {
  for (;;) {
    const result = await core(["wait", terminal, "--timeout", "180"], 195_000);
    if (result.ended) return result;
    if (result.reason !== "timeout") throw new Error(`Could not wait for ${terminal}: ${result.reason}`);
  }
}

export function openTerminalPopup(terminal, folder, title) {
  return openOverlay({ kind: "dialog", modal: true, frame: "none", width: 0.75, height: 0.7,
    layout: { id: "popup-terminal", type: "column", background: "background", terminal_padding: [8, 10],
      children: [
        { id: "popup-title", type: "block", size: { px: 32 },
          content: { mod: "tty-worktree-terminal", props: { terminal, folder, title } } },
        { id: "popup-shell", type: "block", content: { terminal } },
      ] } });
}

export class ToolPopup {
  open(program, cx) {
    if (this.busy) return;
    const space = spaces().find(item => item.active);
    const pane = focused();
    const folder = (pane?.space === space?.id && pane?.cwd) || space?.folder;
    this.busy = true;
    cx.spawn(async () => {
      try { await this.launch(program, folder, space?.machine); }
      catch (error) { notify({ title: `Could not open ${program}`, body: String(error), level: "error" }); }
      finally { this.busy = false; }
    });
  }

  async launch(program, folder, machine) {
    const args = ["run", "--bg", "--no-parent", "--no-notify"];
    if (folder) args.push("--cwd", folder);
    if (machine) args.push("--on", machine);
    const { address: terminal } = await core([...args, "--", program]);
    if (!terminal) throw new Error("Herdr Core did not return a terminal address");

    const overlay = openTerminalPopup(terminal, folder, program);
    let result;
    try { result = await waitForExit(terminal); }
    catch (error) {
      await core(["kill", terminal]).catch(() => {});
      throw error;
    } finally {
      closeOverlay(overlay);
      await core(["rm", terminal]).catch(() => {});
    }
    if (result.exit_code !== 0 && !result.signal) {
      throw new Error(`${program} exited with code ${result.exit_code}. Run it in a terminal for details.`);
    }
  }
}
