import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

export interface PreparationContext {
  accountHome: string;
  env: Readonly<Record<string, string | undefined>>;
}
export interface NativeOpenCodeIdentity {
  version: "2.2.5";
  database: string;
  data: string;
  state: string;
}
interface FileIdentity {
  path: string;
  dev: string;
  ino: string;
  uid: string;
}
const overrides = [
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "OPENCODE_DB",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_TEST_HOME",
  "OPENCODE_CHANNEL",
  "OPENCODE_DISABLE_CHANNEL_DB",
];
const markerName = "opencode-native.json";
const unavailable = () =>
  new Error(
    "OpenCode native identity is not approved; run auth prepare-opencode with outside clients stopped and confirmed default OpenCode 2.2.5 layout",
  );

function layout(context: PreparationContext) {
  const home = context.accountHome;
  if (
    !path.isAbsolute(home) ||
    path.normalize(home) !== home ||
    home === "/" ||
    overrides.some((key) => !!context.env[key]) ||
    (context.env.HOME !== undefined && context.env.HOME !== home)
  )
    throw unavailable();
  const data = path.join(home, ".local/share/opencode");
  const state = path.join(home, ".local/state/opencode");
  const approvalDirectory = path.join(home, ".config/agent-safe");
  return {
    home,
    data,
    state,
    database: path.join(data, "opencode.db"),
    approvalDirectory,
    marker: path.join(approvalDirectory, markerName),
  };
}

async function directory(
  file: string,
  privateMode = false,
): Promise<FileIdentity> {
  const info = await fs.lstat(file, { bigint: true });
  if (
    (await fs.realpath(file)) !== file ||
    !info.isDirectory() ||
    info.uid !== BigInt(process.getuid!()) ||
    (info.mode & 0o022n) !== 0n ||
    (privateMode && (info.mode & 0o777n) !== 0o700n)
  )
    throw unavailable();
  return {
    path: file,
    dev: String(info.dev),
    ino: String(info.ino),
    uid: String(info.uid),
  };
}
async function regular(file: string): Promise<FileIdentity> {
  const info = await fs.lstat(file, { bigint: true });
  if (
    (await fs.realpath(file)) !== file ||
    !info.isFile() ||
    info.uid !== BigInt(process.getuid!()) ||
    info.nlink !== 1n ||
    (info.mode & 0o777n) !== 0o600n
  )
    throw unavailable();
  return {
    path: file,
    dev: String(info.dev),
    ino: String(info.ino),
    uid: String(info.uid),
  };
}
async function inspect(context: PreparationContext) {
  const locations = layout(context);
  const ancestors = new Set<string>();
  for (const leaf of [
    locations.data,
    locations.state,
    path.join(locations.home, ".config"),
  ]) {
    for (
      let current = leaf;
      current !== path.dirname(locations.home);
      current = path.dirname(current)
    ) {
      if (
        !current.startsWith(locations.home + "/") &&
        current !== locations.home
      )
        throw unavailable();
      ancestors.add(current);
      if (current === locations.home) break;
    }
  }
  for (const ancestor of ancestors) await directory(ancestor);
  const identities = {
    home: await directory(locations.home),
    data: await directory(locations.data),
    state: await directory(locations.state),
    database: await regular(locations.database),
  };
  for (const suffix of ["-wal", "-shm"]) {
    try {
      await regular(locations.database + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { locations, identities };
}

export function nativeOpenCodeApprovalPath(
  context: PreparationContext,
): string {
  return layout(context).marker;
}

/** This records the operator's attestation; it never opens SQLite or verifies credentials. */
export async function prepareNativeOpenCode(
  context: PreparationContext & {
    allOutsideClientsStopped: true;
    confirmedVersion: "2.2.5";
    confirmedDefaultLocations: true;
  },
): Promise<NativeOpenCodeIdentity> {
  if (
    context.allOutsideClientsStopped !== true ||
    context.confirmedVersion !== "2.2.5" ||
    context.confirmedDefaultLocations !== true
  )
    throw unavailable();
  const snapshot = await inspect(context);
  try {
    await fs.mkdir(snapshot.locations.approvalDirectory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await directory(snapshot.locations.approvalDirectory, true);
  const marker = await fs.open(
    snapshot.locations.marker,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await marker.writeFile(
      JSON.stringify({
        schema: 1,
        kind: "opencode-native-approval",
        version: "2.2.5",
        identities: snapshot.identities,
      }) + "\n",
    );
    await marker.sync();
  } finally {
    await marker.close();
  }
  // A changed inode/layout during approval is not an approved launch.
  return validatePreparedNativeOpenCode(context);
}

export async function validatePreparedNativeOpenCode(
  context: PreparationContext,
): Promise<NativeOpenCodeIdentity> {
  try {
    const snapshot = await inspect(context);
    await directory(snapshot.locations.approvalDirectory, true);
    const expected = await regular(snapshot.locations.marker);
    const marker = await fs.open(
      snapshot.locations.marker,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let value: unknown;
    try {
      const info = await marker.stat({ bigint: true });
      if (
        String(info.dev) !== expected.dev ||
        String(info.ino) !== expected.ino ||
        info.nlink !== 1n ||
        info.uid !== BigInt(process.getuid!()) ||
        (info.mode & 0o777n) !== 0o600n ||
        info.size > 16_384n
      )
        throw unavailable();
      const buffer = Buffer.alloc(16_385);
      const { bytesRead } = await marker.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 16_384) throw unavailable();
      value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, bytesRead),
        ),
      );
    } finally {
      await marker.close();
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw unavailable();
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).sort().join(",") !==
        "identities,kind,schema,version" ||
      record.schema !== 1 ||
      record.kind !== "opencode-native-approval" ||
      record.version !== "2.2.5" ||
      JSON.stringify(record.identities) !== JSON.stringify(snapshot.identities)
    )
      throw unavailable();
    return Object.freeze({
      version: "2.2.5",
      database: snapshot.locations.database,
      data: snapshot.locations.data,
      state: snapshot.locations.state,
    });
  } catch {
    throw unavailable();
  }
}
