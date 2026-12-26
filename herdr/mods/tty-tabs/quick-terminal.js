import { home, focused, exec, run, shared, setShared, openOverlay, closeOverlay, notify } from "herdr";

export class QuickTerminal {
  machineColor(machine) {
    const host = (machine || this.localHostname || "").split(".")[0];
    return ({ deisslaptop: "#bb9af7", "minibox-one": "#9ece6a", desktop: "#f7768e", "mac-mini": "#7dcfff" })[host] ?? "accent";
  }

  hide() {
    this.wantOpen = false;
    const active = shared("quick.window");
    if (!active) return;
    setShared("quick.window", null);
    closeOverlay(active.id);
    if (active.returnTerminal) run("pane.focus", { terminal: active.returnTerminal });
  }

  toggle(cx) {
    if (this.busy) {
      this.wantOpen = !this.wantOpen;
      if (!this.wantOpen) this.hide();
    } else if (shared("quick.window")) this.hide();
    else this.show(cx);
  }

  cycle(cx) {
    const active = shared("quick.window"), f = focused();
    // Dialog compositions own the keyboard; focused() can still report the
    // underlying model pane in this Herdr version immediately after opening.
    if (!active) {
      // Outside this window, preserve Ctrl+Tab in terminal programs, including
      // programs that negotiate extended keyboard protocols with the core.
      if (f?.terminal) cx.spawn(async () => {
        try { await exec("hc", ["keys", f.terminal, "ctrl+tab"]); }
        catch (error) { console.error(`Could not forward Ctrl+Tab: ${String(error)}`); }
      });
      return;
    }
    if (!this.busy) this.show(cx, active);
  }

  show(cx, previous) {
    this.busy = true; this.wantOpen = true;
    const returnTerminal = previous?.returnTerminal ?? focused()?.terminal;
    cx.spawn(async cx => {
      try {
        let machine = "";
        if (previous) {
          // The UI's machines() exposes layout status, not core connectivity.
          const result = await exec("hc", ["machine", "ls", "--json"]);
          if (!this.wantOpen || shared("quick.window")?.id !== previous.id) return;
          if (result.code !== 0) throw new Error(result.stderr || result.stdout);
          const names = [...new Set(["", ...JSON.parse(result.stdout).machines
            .filter(m => !m.temporary && (m.state === "connected" || m.name === previous.machine))
            .map(m => m.name).sort(), previous.machine])];
          machine = names[(names.indexOf(previous.machine) + 1) % names.length];
          if (machine === previous.machine) return;
        }
        let terminal = (shared("quick.terminals") ?? {})[machine];
        if (terminal) {
          const result = await exec("hc", ["get", terminal, "--json"]);
          if (result.code !== 0 || JSON.parse(result.stdout).state !== "live") terminal = null;
        }
        if (!terminal) {
          const args = ["run", "--json", "--bg", "--keep", "--no-parent", "--no-notify", "--outlive-parent", "--label", "herdr.quick=tty"];
          if (machine) args.push("--on", machine);
          else args.push("--cwd", home());
          // No command: let the target core choose that user's default shell.
          const result = await exec("hc", args);
          if (result.code !== 0) throw new Error(result.stderr || result.stdout);
          terminal = JSON.parse(result.stdout).address;
          if (!terminal) throw new Error("No terminal address returned");
          setShared("quick.terminals", { ...(shared("quick.terminals") ?? {}), [machine]: terminal });
        }
        // Herdr names the local machine ""; resolve its actual hostname once.
        if (!machine && this.localHostname === undefined) {
          try {
            const result = await exec("sh", ["-c", "hostname"]);
            if (result.code === 0) this.localHostname = result.stdout.trim();
          } catch { /* Unknown hosts retain the theme's accent border. */ }
        }
        if (!this.wantOpen) return;
        if (previous && shared("quick.window")?.id !== previous.id) return;
        const current = shared("quick.window");
        if (current) closeOverlay(current.id);
        const id = openOverlay({ kind: "dialog", frame: "none", width: 0.75, height: 0.6,
          layout: { id: "quick-root", type: "column", background: "background", radius: 0,
            border: { width: 1, color: this.machineColor(machine) }, font: "JetBrains Mono", ui_font: "JetBrains Mono", terminal_padding: [8, 10],
            children: [
              { id: "quick-title", type: "block", size: { px: 32 }, content: { mod: "quick-terminal", props: { machine, terminal } } },
              { id: "quick-shell", type: "block", content: { terminal } },
            ] } });
        setShared("quick.window", { id, machine, terminal, returnTerminal });
      } catch (error) {
        if (this.wantOpen) notify({ title: "Could not open quick terminal", body: String(error), level: "error" });
      } finally { this.busy = false; cx.notify(); }
    });
  }
}
