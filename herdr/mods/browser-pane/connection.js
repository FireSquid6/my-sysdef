import { Buffer } from "buffer";
import { connect } from "net";
import * as herdr from "herdr";

const { exec, hc, home } = herdr;
export const SURFACES = 1;
export const showsSurfaces = () => herdr.browserSurfaces?.() === SURFACES;

const HELD_ELSEWHERE = 3;

export function sshOptions(machine, homeDirectory) {
  if (machine.network || typeof machine.target !== "string") return null;
  if (!machine.via) return ["--ssh-to", machine.target];
  const [, config, destination] = /^ssh (?:-F (\S+) )?([^\s-]\S*)$/.exec(machine.target) ?? [];
  if (!destination) return null;
  return [...(config ? ["--ssh-config", config.replace(/^~(?=\/)/, homeDirectory)] : []), "--ssh-to", destination];
}

async function host(name) {
  const result = await hc(["machine", "ls", "--json"]);
  if (result.code !== 0) throw new Error(result.stderr || "Could not list machines");
  const machine = JSON.parse(result.stdout).machines?.find(machine => machine.name === name);
  const options = machine && sshOptions(machine, home());
  if (!options) throw new Error(`${name} is not reachable over plain SSH`);
  return [name, ...options];
}

function join(first, second) {
  const whole = new Uint8Array(first.length + second.length);
  whole.set(first);
  whole.set(second, first.length);
  return whole;
}

export class HeldElsewhere extends Error {}

export async function launch(machine, takeOver) {
  const args = ["pane", ...(showsSurfaces() ? ["--surfaces"] : []), ...(machine ? await host(machine) : []), ...(takeOver ? ["--take-over"] : [])];
  const result = await exec("herdr-browser", args, { timeout: 90_000 });
  const reason = result.stderr.trim().replace(/^herdr-browser: /, "");
  if (result.code === HELD_ELSEWHERE) throw new HeldElsewhere(reason.replace(/ Use --take-over.*$/, ""));
  if (result.code !== 0) throw new Error(reason || "herdr-browser failed");
  return JSON.parse(result.stdout);
}

export class Connection {
  constructor(socket, token, surfaces = false) {
    this.surfaces = surfaces;
    this.socket = socket;
    this.token = token;
    this.unread = new Uint8Array(0);
    this.queue = [];
    this.writing = false;
    this.open = true;
  }

  static async start(machine, takeOver) {
    const { port, token, surfaces } = await launch(machine, takeOver);
    return new Connection(await connect("127.0.0.1", port), token, surfaces === SURFACES);
  }

  async next() {
    for (;;) {
      const end = this.unread.indexOf(10);
      if (end === -1) {
        const bytes = await this.socket.read();
        if (!bytes) throw new Error("The browser stopped.");
        this.unread = join(this.unread, bytes);
        continue;
      }
      const line = Buffer.from(this.unread.slice(0, end)).toString("utf8");
      this.unread = this.unread.slice(end + 1);
      if (line) return JSON.parse(line);
    }
  }

  send(message) {
    if (!this.open) return;
    const last = this.queue.at(-1);
    if (message.type === "move" && last?.type === "move") this.queue.pop();
    if (message.type === "wheel" && last?.type === "wheel") {
      this.queue.pop();
      message = { ...message, dx: message.dx + last.dx, dy: message.dy + last.dy };
    }
    this.queue.push(message);
    if (!this.writing) void this.drain();
  }

  async drain() {
    this.writing = true;
    try {
      while (this.queue.length) await this.socket.write(`${this.queue.splice(0).map(message => JSON.stringify(message)).join("\n")}\n`);
    } catch {
      this.open = false;
    }
    this.writing = false;
  }

  async close() {
    if (!this.open) return;
    this.open = false;
    await this.socket.write('{"type":"close"}\n');
  }
}
