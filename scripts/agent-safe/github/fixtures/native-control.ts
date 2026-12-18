import fs from "node:fs";
import path from "node:path";

export function readNativeFixtureControl(ca: string): {
  port: number;
  ca: string;
} {
  const root = `/run/user/${process.getuid!()}/agent-safe-native-fixture`;
  const directory = fs.lstatSync(root);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid!() ||
    (directory.mode & 0o777) !== 0o700 ||
    fs.realpathSync(root) !== root
  )
    throw Error("Unsafe native fixture directory");
  const descriptor = fs.openSync(
    path.join(root, "control.json"),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const file = fs.fstatSync(descriptor);
    if (
      !file.isFile() ||
      file.uid !== process.getuid!() ||
      (file.mode & 0o777) !== 0o600 ||
      file.size > 4096
    )
      throw Error("Unsafe native fixture control");
    const control = JSON.parse(fs.readFileSync(descriptor, "utf8"));
    if (
      Object.keys(control).sort().join(",") !== "ca,port" ||
      !Number.isInteger(control.port) ||
      control.port < 1 ||
      control.port > 65535 ||
      control.ca !== ca ||
      !ca.startsWith("/nix/store/")
    )
      throw Error("Invalid native fixture control");
    return control;
  } finally {
    fs.closeSync(descriptor);
  }
}
