import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LINUX_LIMITS,
  type HostTools,
  type LinuxRun,
} from "../scripts/agent-safe/linux/runner";

const backend = fileURLToPath(
  new URL("../scripts/agent-safe/linux/", import.meta.url),
);
const tools: HostTools = {
  python: process.env.AGENT_SAFE_TEST_PYTHON ?? "/usr/bin/python3",
  bwrap: process.env.AGENT_SAFE_TEST_BWRAP ?? "/usr/bin/bwrap",
  systemdRun: process.env.AGENT_SAFE_TEST_SYSTEMD_RUN ?? "/usr/bin/systemd-run",
  systemctl: process.env.AGENT_SAFE_TEST_SYSTEMCTL ?? "/usr/bin/systemctl",
};
const nixStore =
  process.env.AGENT_SAFE_TEST_NIX_STORE ??
  "/nix/var/nix/profiles/default/bin/nix-store";
let temporary: string;
let binary: string;
let closure: string[];
let socket: net.Server;
let connections = 0;
let serial = 0;

function checked(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0)
    throw Error(`${command}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
}

beforeAll(async () => {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw Error("actual Linux x86_64 enforcement required");
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safe-linux-test-"));
  binary = fs.realpathSync(process.execPath);
  if (!binary.startsWith("/nix/store/"))
    throw Error("run tests with a Nix-store Bun");
  closure = checked(nixStore, ["--query", "--requisites", binary]).split("\n");
  fs.mkdirSync(path.join(temporary, "rw"));
  fs.mkdirSync(path.join(temporary, "ro"));
  fs.writeFileSync(path.join(temporary, "ro", "readable"), "readonly");
  fs.writeFileSync(path.join(temporary, "outside"), "HOST_SECRET");
  fs.symlinkSync(
    path.join(temporary, "outside"),
    path.join(temporary, "rw", "escape"),
  );
  fs.mkdirSync(path.join(temporary, "rw", "nested"));
  checked(process.env.AGENT_SAFE_TEST_CC ?? "/usr/bin/cc", [
    "-static",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    path.join(backend, "probe.c"),
    "-o",
    path.join(temporary, "rw", "probe"),
  ]);
  fs.chmodSync(path.join(temporary, "rw", "probe"), 0o4755);
  socket = net.createServer((connection) => {
    connections++;
    connection.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(path.join(temporary, "rw", "host.sock"), resolve);
  });
});
afterAll(async () => {
  if (socket)
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
});

function specification(code: string): LinuxRun {
  const state = path.join(temporary, `state-${serial++}`);
  fs.mkdirSync(state, 0o700);
  return {
    state,
    closure,
    argv: [binary, "-e", code],
    path: [path.dirname(binary)],
    cwd: path.join(temporary, "rw"),
    grants: [
      { path: path.join(temporary, "rw"), mode: "rw" },
      { path: path.join(temporary, "ro"), mode: "ro" },
    ],
    limits: { ...DEFAULT_LINUX_LIMITS },
  };
}

function probeCode(mode: string) {
  return `const child=Bun.spawnSync([${JSON.stringify(path.join(temporary, "rw", "probe"))},${JSON.stringify(mode)}],{stdin:"inherit",stdout:"inherit",stderr:"inherit"});if(child.signalCode)console.log("PROBE_SIGNAL",child.signalCode);process.exit(child.exitCode ?? 128);`;
}

async function fixture(spec: LinuxRun) {
  const child = spawn(
    tools.python,
    [path.join(backend, "worker.py"), "--fixture-isolation-only"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, AGENT_SAFE_HOST_SECRET: "secret" },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => {
    stdout += data;
  });
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  child.stdin.write(JSON.stringify({ ...spec, bwrap: tools.bwrap }) + "\n");
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  child.stdin.end();
  return { code, stdout, stderr };
}

describe("step 2 actual isolation, independent of cgroup support", () => {
  test("modes, symlinks, traversal, environment, private home/tmp/PTY, namespaces and descriptor hygiene", async () => {
    const hostNamespaces = Object.fromEntries(
      ["mnt", "pid", "ipc", "net", "user"].map((name) => [
        name,
        fs.readlinkSync(`/proc/self/ns/${name}`),
      ]),
    );
    const spec = specification(`
      const fs=require("fs"),assert=require("assert");
      const rw=${JSON.stringify(path.join(temporary, "rw"))},ro=${JSON.stringify(path.join(temporary, "ro"))};
      assert.equal(fs.readFileSync(ro+"/readable","utf8"),"readonly");
      assert.throws(()=>fs.writeFileSync(ro+"/denied","x"),e=>e.code==="EROFS");
      fs.writeFileSync(rw+"/persist","direct-write");
      for(const target of [rw+"/escape",rw+"/../outside",${JSON.stringify(path.join(temporary, "outside"))},"/usr/bin/sh","/bin/sh","/run/user/1000/bus","/nix/var/nix/daemon-socket/socket"])assert.throws(()=>fs.readFileSync(target));
      assert(fs.statSync(rw+"/host.sock").isSocket());
      assert.equal(process.env.AGENT_SAFE_HOST_SECRET,undefined);
      assert.equal(process.env.HOME,"/home/agent-safe");
      assert(process.stdin.isTTY&&process.stdout.isTTY);
      for(const [name,host] of Object.entries(${JSON.stringify(hostNamespaces)}))assert.notEqual(fs.readlinkSync("/proc/self/ns/"+name),host);
      const status=fs.readFileSync("/proc/self/status","utf8");
      for(const cap of ["CapEff","CapPrm","CapBnd","CapAmb"])assert(new RegExp(cap+":\\\\s+0+").test(status));
      assert(/NoNewPrivs:\\s+1/.test(status));
      assert.equal(fs.readdirSync("/nix/store").sort().join(),${JSON.stringify(
        closure
          .map((root) => path.basename(root))
          .sort()
          .join(),
      )});
      for(const fd of fs.readdirSync("/proc/self/fd")){try{const link=fs.readlinkSync("/proc/self/fd/"+fd);assert(!link.includes(${JSON.stringify(temporary)})&&!link.includes("socket:["));}catch(e){if(e.code!=="ENOENT")throw e;}}
      fs.writeFileSync("/tmp/private","temporary");fs.writeFileSync(process.env.HOME+"/private","home");
      console.log("ISOLATION_OK");`);
    const result = await fixture(spec);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ISOLATION_OK");
    expect(fs.readFileSync(path.join(temporary, "rw", "persist"), "utf8")).toBe(
      "direct-write",
    );
    expect(fs.existsSync(path.join(spec.state, "private"))).toBe(false);
  });

  test("actual libc/direct socket and namespace syscalls denied in descendants; x32/i386 killed", async () => {
    const result = await fixture(specification(probeCode("security")));
    expect(result.stdout).toContain("SECURITY_OK");
    expect(result.code).toBe(0);
    for (const abi of ["x32", "i386"]) {
      const alternate = await fixture(specification(probeCode(abi)));
      expect(alternate.code).not.toBe(0);
      expect(alternate.stdout).toContain("SIGSYS");
    }
    expect(connections).toBe(0);
  });

  test("loopback works privately, no host network interface/route", async () => {
    const loopback = await fixture(
      specification(`
      const fs=require("fs"),assert=require("assert"),net=require("net");
      assert(fs.readFileSync("/proc/net/route","utf8").trim().split("\\n").length===1);
      const server=net.createServer(c=>c.end("private"));
      server.listen(0,"127.0.0.1",()=>{let text="";const client=net.connect(server.address().port,"127.0.0.1");client.on("data",d=>text+=d);client.on("end",()=>{assert.equal(text,"private");server.close(()=>console.log("LOOPBACK_OK"));});});`),
    );
    expect(loopback.code).toBe(0);
    expect(loopback.stdout).toContain("LOOPBACK_OK");
  });

  test("only dedicated trusted config/data are mounted; adapter env is explicit and allowlisted", async () => {
    const spec = specification(`
      const fs=require("fs"),assert=require("assert");
      assert.equal(process.env.PI_OFFLINE,"1");
      assert.equal(process.env.HOME,"/agent-safe/config/home");
      assert.equal(fs.readFileSync("/agent-safe/config/settings","utf8"),"trusted");
      assert.throws(()=>fs.writeFileSync("/agent-safe/config/settings","bad"),e=>e.code==="EROFS");
      assert.throws(()=>fs.readFileSync("/agent-safe/control-secret"));
      assert.deepEqual(fs.readdirSync("/agent-safe").sort(),["config","state"]);
      fs.writeFileSync("/agent-safe/state/transcript","private-data");console.log("CONFIG_OK");`);
    for (const name of ["config", "data"])
      fs.mkdirSync(path.join(spec.state, name), 0o700);
    fs.mkdirSync(path.join(spec.state, "config", "home"));
    fs.writeFileSync(path.join(spec.state, "config", "settings"), "trusted");
    fs.writeFileSync(path.join(spec.state, "control-secret"), "NOT_GUEST_DATA");
    spec.trustedState = true;
    spec.env = { PI_OFFLINE: "1", HOME: "/agent-safe/config/home" };
    const result = await fixture(spec);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("CONFIG_OK");
    expect(
      fs.readFileSync(path.join(spec.state, "data", "transcript"), "utf8"),
    ).toBe("private-data");
    const rejected = await fixture({
      ...spec,
      env: { NODE_OPTIONS: "--require=/host/evil" },
    });
    expect(rejected.code).toBe(125);
    expect(rejected.stderr).toContain("unapproved trusted adapter environment");
  });

  test("Pi native read locks work without making trusted settings writable or persistent", async () => {
    const spec = specification(`
      const fs = require('node:fs'), assert = require('node:assert');
      const root = '/agent-safe/config/pi/';
      assert.equal(fs.readFileSync(root+'settings.json','utf8'), 'trusted');
      fs.mkdirSync(root+'settings.json.lock');
      fs.rmdirSync(root+'settings.json.lock');
      assert.throws(() => fs.writeFileSync(root+'settings.json', 'poison'));
      assert.throws(() => fs.renameSync(root+'models.json', root+'moved'));
      assert.equal(fs.readlinkSync(root+'auth.json'), '/agent-safe/state/auth.json');
      fs.unlinkSync(root+'auth.json');
      fs.writeFileSync(root+'auth.json', 'private-only');
      fs.writeFileSync(root+'poison.json', 'private-only');
      console.log('PI_LOCKS_OK');
    `);
    for (const name of ["config", "data"])
      fs.mkdirSync(path.join(spec.state, name), 0o700);
    fs.mkdirSync(path.join(spec.state, "config/pi"), 0o700);
    for (const name of [
      "settings.json",
      "models.json",
      "SYSTEM.md",
      "APPEND_SYSTEM.md",
    ])
      fs.writeFileSync(path.join(spec.state, "config/pi", name), "trusted");
    fs.symlinkSync(
      "/agent-safe/state/auth.json",
      path.join(spec.state, "config/pi/auth.json"),
    );
    fs.writeFileSync(
      path.join(spec.state, "data/auth.json"),
      "native-private-state",
    );
    Object.assign(spec, {
      trustedState: true,
      nativeConfigLocks: "pi",
      env: { PI_CODING_AGENT_DIR: "/agent-safe/config/pi" },
    });
    const first = await fixture(spec);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("PI_LOCKS_OK");
    spec.argv = [
      binary,
      "-e",
      `
      const fs = require('node:fs'), assert = require('node:assert');
      assert(!fs.existsSync('/agent-safe/config/pi/poison.json'));
      assert.equal(fs.readlinkSync('/agent-safe/config/pi/auth.json'), '/agent-safe/state/auth.json');
      console.log('FRESH_CONFIG_OK');
    `,
    ];
    const second = await fixture(spec);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("FRESH_CONFIG_OK");
    expect(
      fs.readFileSync(path.join(spec.state, "data/auth.json"), "utf8"),
    ).toBe("native-private-state");
  });

  test("openat2 refuses symlink components and descriptors survive path replacement", () => {
    const spec = specification(
      "console.log(require('fs').readFileSync('identity','utf8'))",
    );
    const original = path.join(temporary, "pinned");
    fs.mkdirSync(original);
    fs.writeFileSync(path.join(original, "identity"), "ORIGINAL_INODE");
    const link = path.join(temporary, "redirect");
    fs.symlinkSync(original, link);
    const output = checked(tools.python, [
      "-c",
      `
import sys,json,os,subprocess
sys.path.insert(0,${JSON.stringify(backend)})
from isolation import Boundary,pin,EnforcementError
try:
 pin(${JSON.stringify(link + "/identity")})
 raise AssertionError('symlink accepted')
except EnforcementError: pass
spec=json.loads(${JSON.stringify(JSON.stringify(spec))})
spec.update(bwrap=${JSON.stringify(tools.bwrap)},cwd=${JSON.stringify(original)},grants=[dict(path=${JSON.stringify(original)},mode='rw')])
boundary=Boundary(spec)
os.rename(${JSON.stringify(original)},${JSON.stringify(original + "-old")})
os.mkdir(${JSON.stringify(original)})
open(${JSON.stringify(original + "/identity")},'w').write('REPLACEMENT')
result=subprocess.run(boundary.args,pass_fds=boundary.fds,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
boundary.close()
assert result.returncode==0,result.stderr
assert b'ORIGINAL_INODE' in result.stdout,result.stdout
print('PINNED_OK')`,
    ]);
    expect(output).toBe("PINNED_OK");
  });

  test("actual nested host mount is rejected and missing isolation fails closed", async () => {
    const output = checked(tools.bwrap, [
      "--unshare-user",
      "--bind",
      "/",
      "/",
      "--bind",
      path.join(temporary, "ro"),
      path.join(temporary, "rw", "nested"),
      tools.python,
      "-c",
      `
import sys
sys.path.insert(0,${JSON.stringify(backend)})
from isolation import reject_nested_mounts,EnforcementError
try:
 reject_nested_mounts(${JSON.stringify(path.join(temporary, "rw"))})
 raise AssertionError('nested mount accepted')
except EnforcementError as error: print(error)`,
    ]);
    expect(output).toContain("nested host mount");
    const spec = specification(
      `require('fs').writeFileSync('must-not-execute','bad')`,
    );
    const result = await fixture({ ...spec, closure: [] });
    expect(result.code).toBe(125);
    expect(fs.existsSync(path.join(temporary, "rw", "must-not-execute"))).toBe(
      false,
    );
  });
});
