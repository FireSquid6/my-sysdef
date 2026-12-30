import { Buffer } from "buffer";
import { readFile, unlink } from "fs/promises";
import { connect } from "net";
import { appHome, exec, hc, home } from "herdr";

export function sshOptions(machine, homeDirectory) {
  if (machine.network || typeof machine.target !== "string") return null;
  if (!machine.via) return ["--ssh-to", machine.target];
  const [, config, destination] = /^ssh (?:-F (\S+) )?([^\s-]\S*)$/.exec(machine.target) ?? [];
  if (!destination) return null;
  return [...(config ? ["--ssh-config", config.replace(/^~(?=\/)/, homeDirectory)] : []), "--ssh-to", destination];
}

async function host(name) {
  if (!name) return [];
  const result = await hc(["machine", "ls", "--json"]);
  if (result.code !== 0) throw new Error(result.stderr || "Could not list machines");
  const machine = JSON.parse(result.stdout).machines?.find(machine => machine.name === name);
  const options = machine && sshOptions(machine, home());
  if (!options) throw new Error(`${name} is not reachable over plain SSH`);
  return [name, ...options];
}

async function ask(...args) {
  const result = await exec("herdr-screen", args, { timeout: 60_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim().replace(/^herdr-screen: /, "") || "herdr-screen failed");
  return JSON.parse(result.stdout);
}

let measured;
/** How many of the display's pixels make one of the app's. Asked once, because it takes a picture of the app. */
export const displayScale = appWidth => measured ??= measureScale(appWidth);

async function measureScale(appWidth) {
  const path = `${appHome()}/.herdr-screen-scale-${Math.random().toString(36).slice(2)}.png`;
  try {
    if ((await exec("herdr-app", ["shot", path])).code !== 0) return 1;
    const png = await readFile(path);
    await unlink(path);
    const width = png[16] * 2 ** 24 + png[17] * 2 ** 16 + png[18] * 2 ** 8 + png[19];
    const scale = width / appWidth();
    return scale > 0.5 && scale < 5 ? Math.round(scale * 100) / 100 : 1;
  } catch {
    return 1;
  }
}

export class Connection {
  constructor(socket, first) {
    this.socket = socket;
    this.first = first;
    this.unread = Buffer.alloc(0);
    this.queue = [];
    this.writing = false;
    this.open = true;
  }

  /** Connects to one screen, or, without a source, to a machine's list of them. `first` is what it shows to begin with. */
  static async start(source, machine, view) {
    const { port, token, screens, title, buttons } = await ask(...(source ? ["pane", source] : ["pick"]), ...(await host(machine)));
    const connection = new Connection(await connect("127.0.0.1", port), screens ? { type: "screens", screens } : { type: "opened", title, buttons });
    connection.send({ type: "hello", token, home: appHome(), view: await view() });
    return connection;
  }

  async next() {
    for (;;) {
      const end = this.unread.indexOf(10);
      if (end === -1) {
        const bytes = await this.socket.read();
        if (!bytes) throw new Error("The connection to this screen was lost.");
        this.unread = Buffer.concat([this.unread, Buffer.from(bytes)]);
        continue;
      }
      const line = this.unread.subarray(0, end).toString("utf8");
      this.unread = this.unread.subarray(end + 1);
      if (line) return JSON.parse(line);
    }
  }

  send(message) {
    if (!this.open) return;
    const last = this.queue.at(-1);
    if (message.type === "move" && last?.type === "move") this.queue.pop();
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

  close() {
    this.open = false;
    this.socket.close();
  }
}

/** Where a screen goes in a view: as large as fits, centered, never stretched. */
export function fit(screen, view) {
  const scale = Math.min(view.width / screen.width, view.height / screen.height);
  const [width, height] = [Math.max(1, Math.round(screen.width * scale)), Math.max(1, Math.round(screen.height * scale))];
  return { left: Math.floor((view.width - width) / 2), top: Math.floor((view.height - height) / 2), width, height };
}

/** The pixel of the screen under a point of the picture. */
export function pixel(point, screen, area) {
  const along = (at, size, pixels) => Math.max(0, Math.min(pixels - 1, Math.floor((at / size) * pixels)));
  return { x: along(point.x, area.width, screen.width), y: along(point.y, area.height, screen.height) };
}
