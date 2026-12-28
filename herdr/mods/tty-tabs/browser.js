import { spaces, hc, exec, home, notify, run } from "herdr";

const HELD_ELSEWHERE = 3;

export function sshOptions(machine, homeDirectory) {
  if (machine.network || typeof machine.target !== "string") return null;
  if (!machine.via) return ["--ssh-to", machine.target];
  const [, config, destination] = /^ssh (?:-F (\S+) )?([^\s-]\S*)$/.exec(machine.target) ?? [];
  if (!destination) return null;
  return [...(config ? ["--ssh-config", config.replace(/^~(?=\/)/, homeDirectory)] : []), "--ssh-to", destination];
}

export class BrowserWindows {
  constructor() {
    this.queue = Promise.resolve();
    this.held = null;
  }

  open(cx, { window = false, split = false } = {}) {
    const machine = spaces().find(space => space.active)?.machine ?? null;
    if (window) return this.start(cx, { machine, takeOver: false });
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const pane = { mod: "browser-pane", props: { id, machine } };
    if (split) run("pane.split", { ...pane, direction: "right" });
    else run("tab.new", pane);
  }

  takeOver(cx) {
    const request = this.held;
    this.held = null;
    if (request) this.start(cx, { ...request, takeOver: true });
  }

  start(cx, request) {
    const previous = this.queue;
    this.queue = new Promise(done => {
      cx.spawn(async () => {
        await previous;
        try { await this.launch(request); }
        catch (error) { notify({ title: "Could not open the browser", body: String(error?.message ?? error), level: "error" }); }
        finally { done(); }
      });
    });
  }

  async host(name) {
    if (!name) return [];
    const result = await hc(["machine", "ls", "--json"]);
    if (result.code !== 0) throw new Error(result.stderr || "Could not list machines");
    const machine = JSON.parse(result.stdout).machines?.find(machine => machine.name === name);
    const options = machine && sshOptions(machine, home());
    if (!options) throw new Error(`${name} is not reachable over plain SSH`);
    return [name, ...options];
  }

  async launch(request) {
    const args = ["new", ...await this.host(request.machine), "--window", ...(request.takeOver ? ["--take-over"] : [])];
    const result = await exec("herdr-browser", args, { timeout: 90_000 });
    if (result.code === 0) return;
    const reason = result.stderr.trim().replace(/^herdr-browser: /, "");
    if (result.code !== HELD_ELSEWHERE) throw new Error(reason || "herdr-browser failed");
    this.held = request;
    notify({ title: "The browser is open on another computer", body: "Click to move it here.",
      level: "warning", action: { name: "tty-tabs.browser-take-over" } });
  }
}
