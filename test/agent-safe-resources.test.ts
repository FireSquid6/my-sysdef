import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LINUX_LIMITS, runLinux, type HostTools, type LinuxRun, type LinuxSession } from "../scripts/agent-safe/linux/runner";

const backend = fileURLToPath(new URL("../scripts/agent-safe/linux/", import.meta.url));
const tools: HostTools = {
  python: process.env.AGENT_SAFE_TEST_PYTHON ?? "/usr/bin/python3",
  bwrap: process.env.AGENT_SAFE_TEST_BWRAP ?? "/usr/bin/bwrap",
  systemdRun: process.env.AGENT_SAFE_TEST_SYSTEMD_RUN ?? "/usr/bin/systemd-run",
  systemctl: process.env.AGENT_SAFE_TEST_SYSTEMCTL ?? "/usr/bin/systemctl",
};
let temporary: string;
let binary: string;
let closure: string[];
let serial = 0;
const sessions = new Set<LinuxSession>();

function checked(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw Error(`${command}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
}
beforeAll(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safe-resource-test-"));
  binary = fs.realpathSync(process.execPath);
  if (!binary.startsWith("/nix/store/")) throw Error("run tests with a Nix-store Bun");
  closure = checked(process.env.AGENT_SAFE_TEST_NIX_STORE ?? "/nix/var/nix/profiles/default/bin/nix-store", ["--query", "--requisites", binary]).split("\n");
  fs.mkdirSync(path.join(temporary, "rw"));
  checked(process.env.AGENT_SAFE_TEST_CC ?? "/usr/bin/cc", ["-static", "-O2", "-Wall", "-Wextra", "-Werror", path.join(backend, "probe.c"), "-o", path.join(temporary, "rw", "probe")]);
});
afterAll(async () => {
  for (const session of sessions) await session.stop();
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
});
function specification(code: string): LinuxRun {
  const state = path.join(temporary, `state-${serial++}`);
  fs.mkdirSync(state, 0o700);
  return { state, closure, argv: [binary, "-e", code], path: [path.dirname(binary)],
    cwd: path.join(temporary, "rw"), grants: [{ path: path.join(temporary, "rw"), mode: "rw" }],
    limits: { ...DEFAULT_LINUX_LIMITS } };
}
function probeCode(mode: string) {
  return `const child=Bun.spawnSync([${JSON.stringify(path.join(temporary, "rw", "probe"))},${JSON.stringify(mode)}],{stdin:"inherit",stdout:"inherit",stderr:"inherit"});process.exit(child.exitCode ?? 128);`;
}
function watch(session: LinuxSession, marker: string) {
  let output = "";
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  session.process.stdout.on("data", (data) => { output += data; if (output.includes(marker)) resolveReady(); });
  void session.exited.then((code) => {
    if (!output.includes(marker)) rejectReady(Error(`guest exited ${code} before ${marker}: ${output}`));
  }, rejectReady);
  void ready.catch(() => {});
  return ready;
}
async function launch(spec: LinuxRun) {
  const session = await runLinux(spec, tools);
  sessions.add(session);
  void session.exited.finally(() => sessions.delete(session));
  return session;
}
function cgroupPids(root: string): number[] {
  try { return fs.readFileSync(path.join(root, "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean).map(Number); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}
function counters(root: string, name: string): Record<string, number> {
  return Object.fromEntries(fs.readFileSync(path.join(root, name), "utf8").trim().split("\n").map((line) => {
    const [key, value] = line.split(" "); return [key, Number(value)];
  }));
}

describe("step 3 actual cgroup limits and whole-scope lifecycle", () => {
  test("default quota/memory/zero swap/tasks read back before exec", async () => {
    const session = await launch(specification("console.log('DEFAULT_READY');process.stdin.resume()"));
    const ready = watch(session, "DEFAULT_READY");
    const effective = await session.enforced;
    await ready;
    expect(effective["cpu.max"]).toBe("200000 100000");
    expect(effective["memory.max"]).toBe("4294967296");
    expect(effective["memory.swap.max"]).toBe("0");
    expect(effective["pids.max"]).toBe("256");
    await session.stop(); await session.exited;
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("configured finite swap override is applied and read back, not silently replaced", async () => {
    const spec = specification("console.log('SWAP_READY');process.stdin.resume()");
    spec.limits.memory_swap_max = "16M";
    const session = await launch(spec);
    const ready = watch(session, "SWAP_READY");
    const effective = await session.enforced;
    await ready;
    expect(effective["memory.swap.max"]).toBe("16777216");
    await session.stop(); await session.exited;
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("large PTY paste and output are backpressured without truncation or killing session", async () => {
    const size = 256 * 1024;
    const code = `
      const assert=require("assert");let received=0;
      process.stdin.setRawMode(true);
      process.stdin.on("data",chunk=>{for(const byte of chunk)assert.equal(byte,65);received+=chunk.length;
        if(received===${size}){process.stdout.write("X".repeat(${size})+"INPUT_OK\\n",()=>process.exit(0));}
        assert(received<=${size});});
      console.log("INPUT_READY");`;
    const session = await launch(specification(code));
    const ready = watch(session, "INPUT_READY");
    let output = "";
    session.process.stdout.on("data", (chunk) => { output += chunk; });
    const effective = await session.enforced;
    await ready;
    await session.input(Buffer.alloc(size, 65));
    expect(await session.exited).toBe(0);
    expect(output).toContain("INPUT_OK");
    expect(output.split("X").length - 1).toBe(size);
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("anonymous relay pipes pass only to trusted bootstrap and close before client spawn", async () => {
    const code = `
      const fs=require("fs"),assert=require("assert");
      const read=Number(process.env.AGENT_SAFE_RELAY_READ_FD),write=Number(process.env.AGENT_SAFE_RELAY_WRITE_FD);
      const links=[fs.readlinkSync("/proc/self/fd/"+read),fs.readlinkSync("/proc/self/fd/"+write)];
      assert(links.every(link=>link.startsWith("pipe:[")));
      fs.writeSync(write,Buffer.from("operation-request\\n"));
      const response=Buffer.alloc(128),size=fs.readSync(read,response,0,response.length,null);
      assert.equal(response.subarray(0,size).toString(),"operation-response\\n");
      fs.closeSync(read);fs.closeSync(write);
      const child=Bun.spawnSync([process.execPath,"-e",'const fs=require("fs"),assert=require("assert");for(const pid of fs.readdirSync("/proc").filter(x=>/^\\\\d+$/.test(x))){for(const fd of fs.readdirSync("/proc/"+pid+"/fd")){try{assert(!'+JSON.stringify(links)+'.includes(fs.readlinkSync("/proc/"+pid+"/fd/"+fd)))}catch(e){if(e.code!=="ENOENT"&&e.code!=="EACCES")throw e}}}'],{stdout:"inherit",stderr:"inherit"});
      assert.equal(child.exitCode,0);console.log("RELAY_OK");`;
    const session = await launch({ ...specification(code), relay: true });
    const ready = watch(session, "RELAY_OK");
    let request = "";
    session.relayRequests.on("data", (chunk) => {
      request += chunk;
      if (request.endsWith("\n")) void session.relayResponse(Buffer.from("operation-response\n"));
    });
    const effective = await session.enforced;
    await ready;
    expect(await session.exited).toBe(0);
    expect(request).toBe("operation-request\n");
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("no dedicated cgroup or mismatched readback cannot execute guest", () => {
    const spec = specification(`require('fs').writeFileSync('must-not-execute','bad')`);
    const result = spawnSync(tools.python, [path.join(backend, "worker.py")], { input: JSON.stringify({ ...spec, unit: "agent-safe-invalid.service", bwrap: tools.bwrap }) + "\n", encoding: "utf8" });
    expect(result.status).toBe(125);
    expect(result.stderr).toContain("dedicated transient service");
    expect(fs.existsSync(path.join(temporary, "rw", "must-not-execute"))).toBe(false);
    const unit = `agent-safe-mismatch-test-${process.pid}.service`;
    const mismatched = spawnSync(tools.systemdRun, ["--user", "--quiet", "--wait", "--pipe", "--collect", `--unit=${unit}`,
      "--property=CPUQuota=200%", "--property=MemoryMax=4G", "--property=MemorySwapMax=0", "--property=TasksMax=256",
      tools.python, path.join(backend, "worker.py")], {
      input: JSON.stringify({ ...spec, unit, limits: { ...spec.limits, cpu_quota_percent: 201 }, bwrap: tools.bwrap }) + "\n", encoding: "utf8",
    });
    expect(mismatched.status).not.toBe(0);
    expect(mismatched.stderr).toContain("effective CPU quota differs");
    expect(fs.existsSync(path.join(temporary, "rw", "must-not-execute"))).toBe(false);
  });

  for (const mode of ["tasks", "memory", "cpu"]) {
    test(`actual aggregate ${mode} enforcement under bounded fixture limits`, async () => {
      const spec = specification(probeCode(mode));
      spec.limits = { cpu_quota_percent: 25, memory_max: "128M", memory_swap_max: "0", tasks_max: 48 };
      const session = await launch(spec);
      const ready = watch(session, "RESOURCE_READY");
      const effective = await session.enforced;
      await ready;
      if (mode === "tasks") expect(counters(effective.path, "pids.events").max).toBeGreaterThan(0);
      if (mode === "memory") expect(counters(effective.path, "memory.events").oom_kill).toBeGreaterThan(0);
      if (mode === "cpu") expect(counters(effective.path, "cpu.stat").nr_throttled).toBeGreaterThan(0);
      session.input(Buffer.from("\n"));
      expect(await session.exited).toBe(0);
      expect(cgroupPids(effective.path)).toEqual([]);
    });
  }

  test("exit kills detached descendants", async () => {
    const session = await launch(specification(probeCode("detach-exit")));
    const effective = await session.enforced;
    expect(await session.exited).toBe(0);
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  for (const mode of ["stop", "lease-loss", "restart", "interrupt"]) {
    test(`${mode} kills detached children, not just terminal foreground`, async () => {
      const spec = specification(probeCode("detach-hold"));
      const session = await launch(spec);
      const ready = watch(session, "DETACHED_READY");
      const effective = await session.enforced;
      await ready;
      expect(cgroupPids(effective.path).length).toBeGreaterThan(2);
      if (mode === "stop") await session.stop();
      else if (mode === "lease-loss") session.process.stdin.end();
      else if (mode === "interrupt") checked(tools.systemctl, ["--user", "kill", "--kill-whom=main", "--signal=SIGINT", session.unit]);
      else {
        const next = await launch({ ...spec, argv: [binary, "-e", "console.log('RESTARTED')"] });
        expect(await next.exited).toBe(0);
      }
      await session.exited;
      expect(cgroupPids(effective.path)).toEqual([]);
    });
  }
});
