import fs from "node:fs";
import path from "node:path";

export interface Registration {
  schema: 1;
  session: string;
  client: string;
  project: string;
  capability: string;
  socket: string;
}
function directory(target: string, uid: number, privateMode: boolean): void {
  const info = fs.lstatSync(target);
  if (
    !info.isDirectory() ||
    info.uid !== uid ||
    fs.realpathSync(target) !== target ||
    (privateMode ? (info.mode & 0o777) !== 0o700 : info.mode & 0o022)
  )
    throw Error(
      "Host approval registry must be canonical, user-owned and private",
    );
}
export function controlRoot(home: string, uid: number, create = false): string {
  directory(home, uid, false);
  let target = home;
  for (const name of [".local", "state", "agent-safe", "control"]) {
    target = path.join(target, name);
    if (create && !fs.existsSync(target)) fs.mkdirSync(target, { mode: 0o700 });
    directory(target, uid, name === "agent-safe" || name === "control");
  }
  return target;
}
export function readHostRegistry(home: string, uid: number): Registration[] {
  let root: string;
  try {
    root = controlRoot(home, uid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return fs.readdirSync(root).map((name) => {
    if (!/^[0-9a-f]{16}$/.test(name))
      throw Error("Unexpected host registry entry");
    const parent = path.join(root, name);
    directory(parent, uid, true);
    const descriptor = fs.openSync(
      path.join(parent, "registry.json"),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const info = fs.fstatSync(descriptor);
      if (
        !info.isFile() ||
        info.uid !== uid ||
        (info.mode & 0o777) !== 0o600 ||
        info.nlink !== 1 ||
        info.size > 8192
      )
        throw Error("Unsafe host registry record");
      let value: Registration;
      try {
        value = JSON.parse(fs.readFileSync(descriptor, "utf8")) as Registration;
      } catch {
        throw Error("Invalid private host registry record");
      }
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw Error("Invalid private host registry record");
      if (
        Object.keys(value).sort().join(",") !==
          "capability,client,project,schema,session,socket" ||
        value.schema !== 1 ||
        typeof value.capability !== "string" ||
        !/^[0-9a-f]{64}$/.test(value.capability) ||
        typeof value.session !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(value.session) ||
        typeof value.client !== "string" ||
        typeof value.project !== "string" ||
        value.socket !== path.join(parent, "host.sock")
      )
        throw Error("Invalid host registry binding");
      const socket = fs.lstatSync(value.socket);
      if (
        !socket.isSocket() ||
        socket.uid !== uid ||
        (socket.mode & 0o777) !== 0o600
      )
        throw Error("Unsafe or stale host approval socket");
      return value;
    } finally {
      fs.closeSync(descriptor);
    }
  });
}
