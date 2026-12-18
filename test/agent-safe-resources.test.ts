import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAuthfsHandle, startAuthfs } from "../scripts/agent-safe/authfs";
import {
  DEFAULT_LINUX_LIMITS,
  runLinux,
  stopLinuxSession,
  type HostTools,
  type LinuxRun,
  type LinuxSession,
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
let temporary: string;
let binary: string;
let closure: string[];
let serial = 0;
const sessions = new Set<LinuxSession>();

function checked(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0)
    throw Error(`${command}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
}
beforeAll(() => {
  temporary = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-safe-resource-test-"),
  );
  binary = fs.realpathSync(process.execPath);
  if (!binary.startsWith("/nix/store/"))
    throw Error("run tests with a Nix-store Bun");
  closure = checked(
    process.env.AGENT_SAFE_TEST_NIX_STORE ??
      "/nix/var/nix/profiles/default/bin/nix-store",
    ["--query", "--requisites", binary],
  ).split("\n");
  fs.mkdirSync(path.join(temporary, "rw"));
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
});
afterAll(async () => {
  for (const session of sessions) await session.stop();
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
    grants: [{ path: path.join(temporary, "rw"), mode: "rw" }],
    limits: { ...DEFAULT_LINUX_LIMITS },
  };
}
function probeCode(mode: string) {
  return `const child=Bun.spawnSync([${JSON.stringify(path.join(temporary, "rw", "probe"))},${JSON.stringify(mode)}],{stdin:"inherit",stdout:"inherit",stderr:"inherit"});process.exit(child.exitCode ?? 128);`;
}
function watch(session: LinuxSession, marker: string) {
  let output = "";
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  session.process.stdout.on("data", (data) => {
    output += data;
    if (output.includes(marker)) resolveReady();
  });
  void session.exited.then((code) => {
    if (!output.includes(marker))
      rejectReady(Error(`guest exited ${code} before ${marker}: ${output}`));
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
  try {
    return fs
      .readFileSync(path.join(root, "cgroup.procs"), "utf8")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
function counters(root: string, name: string): Record<string, number> {
  return Object.fromEntries(
    fs
      .readFileSync(path.join(root, name), "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [key, value] = line.split(" ");
        return [key, Number(value)];
      }),
  );
}

describe("step 3 actual cgroup limits and whole-scope lifecycle", () => {
  test("default quota/memory/zero swap/tasks read back before exec", async () => {
    const session = await launch(
      specification("console.log('DEFAULT_READY');process.stdin.resume()"),
    );
    const ready = watch(session, "DEFAULT_READY");
    const effective = await session.enforced;
    await ready;
    expect(effective["cpu.max"]).toBe("200000 100000");
    expect(effective["memory.max"]).toBe("4294967296");
    expect(effective["memory.swap.max"]).toBe("0");
    expect(effective["pids.max"]).toBe("256");
    await session.stop();
    await session.exited;
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("host control helpers do not inherit project loader, Python, shell or proxy overrides", async () => {
    const marker = path.join(temporary, "host-hook-executed");
    const hook = path.join(temporary, "poison-hook.sh");
    const control = path.join(temporary, "verified-systemctl");
    fs.writeFileSync(hook, `printf poison > ${JSON.stringify(marker)}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(
      control,
      `#!/bin/bash\nset -e\nfor key in BASH_ENV PYTHONPATH PYTHONHOME LD_PRELOAD HTTPS_PROXY NODE_OPTIONS; do\n  [[ ! -v $key ]] || exit 90\ndone\nexec ${JSON.stringify(tools.systemctl)} "$@"\n`,
      { mode: 0o700 },
    );
    const overrides = {
      BASH_ENV: hook,
      PYTHONPATH: path.join(temporary, "project-modules"),
      PYTHONHOME: path.join(temporary, "not-python"),
      LD_PRELOAD: "/missing-agent-safe-loader.so",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NODE_OPTIONS: "--require=/missing-agent-safe-hook.js",
    };
    const original = Object.fromEntries(
      Object.keys(overrides).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, overrides);
    let session: LinuxSession | undefined;
    try {
      session = await runLinux(
        specification("console.log('CLEAN_HOST_ENV');process.stdin.resume()"),
        { ...tools, systemctl: control },
      );
      sessions.add(session);
      const ready = watch(session, "CLEAN_HOST_ENV");
      await session.enforced;
      await ready;
      expect(fs.existsSync(marker)).toBe(false);
      await session.stop();
      await session.exited;
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (session) {
        await session.stop();
        sessions.delete(session);
      }
    }
  });

  test("stop accepts a unit collected between show and stop, but preserves real failures", async () => {
    const state = specification("").state;
    const control = path.join(temporary, "collected-unit-control");
    fs.writeFileSync(
      control,
      `#!/bin/bash\nif [[ "$2" == stop ]]; then echo 'expected stop failure' >&2; exit 1; fi\nif [[ -f "$0.counter" ]]; then echo not-found; else touch "$0.counter"; echo loaded; fi\n`,
      { mode: 0o700 },
    );
    await stopLinuxSession(state, { ...tools, systemctl: control });
    fs.writeFileSync(
      control,
      `#!/bin/bash\nif [[ "$2" == stop ]]; then echo 'expected stop failure' >&2; exit 1; fi\necho loaded\n`,
      { mode: 0o700 },
    );
    await expect(
      stopLinuxSession(state, { ...tools, systemctl: control }),
    ).rejects.toThrow("expected stop failure");
  });

  test("configured finite swap override is applied and read back, not silently replaced", async () => {
    const spec = specification(
      "console.log('SWAP_READY');process.stdin.resume()",
    );
    spec.limits.memory_swap_max = "16M";
    const session = await launch(spec);
    const ready = watch(session, "SWAP_READY");
    const effective = await session.enforced;
    await ready;
    expect(effective["memory.swap.max"]).toBe("16777216");
    await session.stop();
    await session.exited;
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
    session.process.stdout.on("data", (chunk) => {
      output += chunk;
    });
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
    let diagnostics = "";
    session.process.stderr.on("data", (chunk) => {
      diagnostics += chunk;
    });
    let request = "";
    session.relayRequests.on("data", (chunk) => {
      request += chunk;
      if (request.endsWith("\n"))
        void session.relayResponse(Buffer.from("operation-response\n"));
    });
    const effective = await session.enforced;
    await ready;
    expect(await session.exited).toBe(0);
    expect(request).toBe("operation-request\n");
    expect(diagnostics).not.toContain("AGENT_SAFE_");
    expect(diagnostics).not.toContain("operation-request");
    expect(diagnostics).not.toContain(
      Buffer.from("operation-request\n").toString("base64"),
    );
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("access and model pipes are distinct and access completes before a pending model response", async () => {
    const code = `
      const fs=require("fs"),assert=require("assert");
      const names=["AGENT_SAFE_RELAY_READ_FD","AGENT_SAFE_RELAY_WRITE_FD","AGENT_SAFE_ACCESS_READ_FD","AGENT_SAFE_ACCESS_WRITE_FD"];
      const descriptors=names.map(name=>Number(process.env[name]));
      const links=descriptors.map(fd=>fs.readlinkSync("/proc/self/fd/"+fd));
      assert.equal(new Set(links).size,4);assert(links.every(link=>link.startsWith("pipe:[")));
      fs.writeSync(descriptors[1],Buffer.from("model-request\\n"));
      fs.writeSync(descriptors[3],Buffer.from("access-request\\n"));
      for(const [fd,expected] of [[descriptors[2],"access-response\\n"],[descriptors[0],"model-response\\n"]]){
        const buffer=Buffer.alloc(128),size=fs.readSync(fd,buffer,0,buffer.length,null);
        assert.equal(buffer.subarray(0,size).toString(),expected);
      }
      for(const fd of descriptors)fs.closeSync(fd);
      const env={...process.env};for(const name of names)delete env[name];
      const child=Bun.spawnSync([process.execPath,"-e",'const fs=require("fs"),assert=require("assert");for(const fd of fs.readdirSync("/proc/self/fd")){try{assert(!'+JSON.stringify(links)+'.includes(fs.readlinkSync("/proc/self/fd/"+fd)))}catch(e){if(e.code!=="ENOENT")throw e}}'],{env,stdout:"inherit",stderr:"inherit"});
      assert.equal(child.exitCode,0);console.log("SEPARATE_ACCESS_OK");`;
    const session = await launch({
      ...specification(code),
      relay: true,
      access: true,
    });
    const ready = watch(session, "SEPARATE_ACCESS_OK");
    let modelRequest = "";
    session.relayRequests.on("data", (chunk) => {
      modelRequest += chunk;
    });
    const exchange = new Promise<string>((resolve, reject) => {
      let accessRequest = "";
      const receive = (chunk: Buffer) => {
        accessRequest += chunk;
        if (!accessRequest.endsWith("\n")) return;
        session.accessRequests.off("data", receive);
        void session
          .accessResponse(Buffer.from("access-response\n"))
          .then(() => session.relayResponse(Buffer.from("model-response\n")))
          .then(() => resolve(accessRequest), reject);
      };
      session.accessRequests.on("data", receive);
      void session.exited.then((code) => {
        if (!accessRequest.endsWith("\n"))
          reject(Error(`access channel closed (${code})`));
      }, reject);
    });
    const effective = await session.enforced;
    expect(await exchange).toBe("access-request\n");
    await ready;
    expect(await session.exited).toBe(0);
    expect(modelRequest).toBe("model-request\n");
    expect(cgroupPids(effective.path)).toEqual([]);
  });

  test("a full model response pipe cannot block the independent access response", async () => {
    const spec = specification(`
      const { spawnSync } = require('node:child_process');
      const names = ['AGENT_SAFE_RELAY_WRITE_FD', 'AGENT_SAFE_RELAY_READ_FD',
        'AGENT_SAFE_ACCESS_WRITE_FD', 'AGENT_SAFE_ACCESS_READ_FD'];
      const result = spawnSync(${JSON.stringify(path.join(temporary, "rw", "probe"))},
        ['channel-backpressure'], { stdio: [0, 1, 2, 'ignore', ...names.map(name => Number(process.env[name]))] });
      if (result.error) throw result.error;
      process.exit(result.status ?? 128);
    `);
    const session = await launch({ ...spec, relay: true, access: true });
    let output = "";
    session.process.stdout.on("data", (chunk) => {
      output += chunk;
    });
    const capacityReady = watch(session, "MODEL_CAPACITY ");
    const complete = watch(session, "LANES_UNBLOCKED");
    await session.enforced;
    await capacityReady;
    const capacity = Number(/MODEL_CAPACITY (\d+)\r?\n/.exec(output)?.[1]);
    expect(Number.isSafeInteger(capacity) && capacity >= 4096).toBe(true);
    try {
      await session.relayResponse(Buffer.alloc(capacity, "a"));
      const blockedModel = session.relayResponse(Buffer.alloc(4096, "b"));
      void blockedModel.catch(() => {});
      await session.accessResponse(Buffer.from("allow\n"));
      await blockedModel;
      await complete;
      await session.input(Buffer.from("release\n"));
      expect(await session.exited).toBe(0);
    } catch (error) {
      throw new Error(`Channel probe output: ${output}`, { cause: error });
    }
  });

  test("GitHub packets have a separate large request lane and no inherited native descriptors", async () => {
    const size = 128 * 1024;
    const code = `
      const fs = require('node:fs'), assert = require('node:assert');
      const names = ['AGENT_SAFE_RELAY_READ_FD', 'AGENT_SAFE_RELAY_WRITE_FD',
        'AGENT_SAFE_ACCESS_READ_FD', 'AGENT_SAFE_ACCESS_WRITE_FD',
        'AGENT_SAFE_GITHUB_READ_FD', 'AGENT_SAFE_GITHUB_WRITE_FD'];
      const descriptors = names.map(name => Number(process.env[name]));
      const links = descriptors.map(fd => fs.readlinkSync('/proc/self/fd/'+fd));
      assert.equal(new Set(links).size, 6);
      const payload = Buffer.alloc(${size}, 'g');
      for (let offset = 0; offset < payload.length;)
        offset += fs.writeSync(descriptors[5], payload.subarray(offset));
      const response = Buffer.alloc(payload.length);
      for (let offset = 0; offset < response.length;) {
        const count = fs.readSync(descriptors[4], response, offset, response.length-offset, null);
        assert(count > 0); offset += count;
      }
      assert.deepEqual(response, payload);
      for (const fd of descriptors) fs.closeSync(fd);
      const env = {...process.env}; for (const name of names) delete env[name];
      const child = Bun.spawnSync([process.execPath, '-e',
        'const fs=require("node:fs"),assert=require("node:assert");for(const fd of fs.readdirSync("/proc/self/fd")){let target;try{target=fs.readlinkSync("/proc/self/fd/"+fd)}catch(error){if(error.code==="ENOENT")continue;throw error}assert(!'+JSON.stringify(links)+'.includes(target))}'],
        {env, stdout:'inherit', stderr:'inherit'});
      assert.equal(child.exitCode, 0);
      console.log('GITHUB_PACKET_OK');
    `;
    const session = await launch({
      ...specification(code),
      relay: true,
      access: true,
      github: true,
    });
    const ready = watch(session, "GITHUB_PACKET_OK");
    let received = 0;
    const chunks: Buffer[] = [];
    const response = new Promise<void>((resolve, reject) => {
      session.githubRequests.on("data", (chunk) => {
        received += chunk.length;
        chunks.push(chunk);
        if (received > size) {
          reject(Error("GitHub packet exceeded expected fixture bytes"));
          return;
        }
        if (received === size)
          void session
            .githubResponse(Buffer.concat(chunks))
            .then(resolve, reject);
      });
      void session.exited.then((code) => {
        if (received !== size) reject(Error(`GitHub channel exited ${code}`));
      }, reject);
    });
    session.relayRequests.on("data", () => {
      throw Error("GitHub bytes reached model lane");
    });
    session.accessRequests.on("data", () => {
      throw Error("GitHub bytes reached filesystem lane");
    });
    await session.enforced;
    await response;
    await ready;
    expect(received).toBe(size);
    expect(await session.exited).toBe(0);
  });

  test("GitHub transport EOF is observable before native exit and rejects later responses", async () => {
    const session = await launch({ ...specification(`
      const fs=require('node:fs');
      fs.closeSync(Number(process.env.AGENT_SAFE_GITHUB_READ_FD));
      fs.closeSync(Number(process.env.AGENT_SAFE_GITHUB_WRITE_FD));
      console.log('GITHUB_CLOSED'); process.stdin.resume();
    `), github: true });
    const ready = watch(session, "GITHUB_CLOSED");
    const closed = new Promise<void>(resolve => session.githubRequests.once("close", resolve));
    await session.enforced; await ready; await closed;
    await expect(session.githubResponse(Buffer.from("late"))).rejects.toThrow("unavailable");
    await session.stop(); await session.exited;
  });

  test("disabled access channel rejects writes without creating a request capability", async () => {
    const session = await launch(
      specification("console.log('ACCESS_DISABLED');process.stdin.resume()"),
    );
    const ready = watch(session, "ACCESS_DISABLED");
    await session.enforced;
    await ready;
    await expect(
      session.accessResponse(Buffer.from("no-channel")),
    ).rejects.toThrow("unavailable");
    await expect(
      session.githubResponse(Buffer.from("no-channel")),
    ).rejects.toThrow("unavailable");
    await session.stop();
    await session.exited;
  });

  test.skipIf(!process.env.AGENT_SAFE_TEST_AUTHFS)(
    "actual branded authfs mounts through the full backend without exposing other credentials",
    async () => {
      const directory = path.join(temporary, "auth-source");
      const staging = path.join(temporary, "auth-staging");
      fs.mkdirSync(directory, 0o700);
      fs.mkdirSync(staging, 0o700);
      const sourceAuthPath = path.join(directory, "auth.json");
      const original = {
        anthropic: {
          type: "oauth",
          access: "sk-ant-oat01-fixture-access",
          refresh: "fixture-refresh",
          expires: 0,
        },
        decoy: { type: "api_key", key: "unrelated-fixture-secret" },
      };
      fs.writeFileSync(sourceAuthPath, JSON.stringify(original), {
        mode: 0o600,
      });
      const handle = await startAuthfs({
        binary: process.env.AGENT_SAFE_TEST_AUTHFS!,
        sourceAuthPath,
        provider: "anthropic",
        stagingParent: staging,
        tools,
      });
      let session: LinuxSession | undefined;
      try {
        expect(isAuthfsHandle(handle)).toBe(true);
        const filename = JSON.stringify(
          path.join(handle.destination, "auth.json"),
        );
        const spec = specification(`
        const fs = require('node:fs'), assert = require('node:assert');
        const filename = ${filename};
        const view = JSON.parse(fs.readFileSync(filename, 'utf8'));
        assert.deepEqual(Object.keys(view), ['anthropic']);
        assert.equal(view.anthropic.access, 'sk-ant-oat01-fixture-access');
        fs.mkdirSync(filename+'.lock');
        try {
          console.log('AUTHFS_REFRESH_BEGIN');
          const release = Buffer.alloc(32);
          assert(fs.readSync(0, release, 0, release.length, null) > 0);
          view.anthropic.access = 'sk-ant-oat01-fixture-rotated-access';
          view.anthropic.refresh = 'fixture-rotated-refresh';
          view.anthropic.expires = Date.now()+3600000-300000;
          fs.writeFileSync(filename, JSON.stringify(view));
        } finally { fs.rmdirSync(filename+'.lock'); }
        console.log('AUTHFS_MOUNT_OK');
      `);
        const { client, provider, source, destination, identity } = handle;
        session = await launch({
          ...spec,
          nativeAuthViews: [
            { client, provider, source, destination, identity },
          ],
        });
        const ready = watch(session, "AUTHFS_MOUNT_OK");
        const refresh = watch(session, "AUTHFS_REFRESH_BEGIN");
        await session.enforced;
        await refresh;
        expect(handle.schema).toBe(2);
        expect(handle.receiptBound && handle.inferenceBound).toBe(true);
        const digest = createHash("sha256").update("fixture-refresh").digest("hex");
        const nonce = await handle.beginRefresh(digest);
        await handle.commitReceipt(nonce, { access: "sk-ant-oat01-fixture-rotated-access",
          refresh: "fixture-rotated-refresh", expiresInMs: 3600000, earlyExpiryMs: 300000 });
        await session.input(Buffer.from("continue\n"));
        await ready;
        expect(await session.exited).toBe(0);
        const persisted = JSON.parse(fs.readFileSync(sourceAuthPath, "utf8"));
        expect(persisted.decoy).toEqual(original.decoy);
        expect(persisted.anthropic).toMatchObject({
          type: "oauth",
          access: "sk-ant-oat01-fixture-rotated-access",
          refresh: "fixture-rotated-refresh",
        });
        expect(Number.isSafeInteger(persisted.anthropic.expires)).toBe(true);
      } finally {
        if (session) {
          await session.stop();
          await session.exited;
        }
        await handle.close();
      }
      expect(isAuthfsHandle(handle)).toBe(false);
      expect(fs.readdirSync(staging)).toEqual([]);
    },
  );

  test("native auth views cannot turn raw directories or policy grants into writable host auth", async () => {
    const source = path.join(temporary, "raw-auth-directory");
    fs.mkdirSync(source, { mode: 0o700 });
    const info = fs.statSync(source);
    const view = {
      client: "pi" as const,
      provider: "anthropic" as const,
      source,
      destination: path.join(temporary, "native-auth-target"),
      identity: {
        device: info.dev,
        inode: info.ino,
        filesystemType: 0x65735546,
      },
    };
    const cases = [
      [view],
      [{ ...view, destination: "/" }],
      [{ ...view, destination: path.join(temporary, "rw") }],
      [{ ...view, source: path.join(temporary, "rw") }],
      [{ ...view, identity: { ...view.identity, filesystemType: 0 } }],
      [view, view],
    ];
    for (const nativeAuthViews of cases) {
      const spec = specification(
        "require('fs').writeFileSync('unsafe-auth-executed','bad')",
      );
      const session = await launch({ ...spec, nativeAuthViews });
      await session.enforced;
      expect(await session.exited).toBe(125);
      expect(
        fs.existsSync(path.join(temporary, "rw/unsafe-auth-executed")),
      ).toBe(false);
    }
  });

  test("no dedicated cgroup or mismatched readback cannot execute guest", () => {
    const spec = specification(
      `require('fs').writeFileSync('must-not-execute','bad')`,
    );
    const result = spawnSync(tools.python, [path.join(backend, "worker.py")], {
      input:
        JSON.stringify({
          ...spec,
          unit: "agent-safe-invalid.service",
          bwrap: tools.bwrap,
        }) + "\n",
      encoding: "utf8",
    });
    expect(result.status).toBe(125);
    expect(result.stderr).toContain("dedicated transient service");
    expect(fs.existsSync(path.join(temporary, "rw", "must-not-execute"))).toBe(
      false,
    );
    const unit = `agent-safe-mismatch-test-${process.pid}.service`;
    const mismatched = spawnSync(
      tools.systemdRun,
      [
        "--user",
        "--quiet",
        "--wait",
        "--pipe",
        "--collect",
        `--unit=${unit}`,
        "--property=CPUQuota=200%",
        "--property=MemoryMax=4G",
        "--property=MemorySwapMax=0",
        "--property=TasksMax=256",
        tools.python,
        path.join(backend, "worker.py"),
      ],
      {
        input:
          JSON.stringify({
            ...spec,
            unit,
            limits: { ...spec.limits, cpu_quota_percent: 201 },
            bwrap: tools.bwrap,
          }) + "\n",
        encoding: "utf8",
      },
    );
    expect(mismatched.status).not.toBe(0);
    expect(mismatched.stderr).toContain("effective CPU quota differs");
    expect(fs.existsSync(path.join(temporary, "rw", "must-not-execute"))).toBe(
      false,
    );
  });

  for (const mode of ["tasks", "memory", "cpu"]) {
    test(`actual aggregate ${mode} enforcement under bounded fixture limits`, async () => {
      const spec = specification(probeCode(mode));
      spec.limits = {
        cpu_quota_percent: 25,
        memory_max: "128M",
        memory_swap_max: "0",
        tasks_max: 48,
      };
      const session = await launch(spec);
      const ready = watch(session, "RESOURCE_READY");
      const effective = await session.enforced;
      await ready;
      if (mode === "tasks")
        expect(counters(effective.path, "pids.events").max).toBeGreaterThan(0);
      if (mode === "memory")
        expect(
          counters(effective.path, "memory.events").oom_kill,
        ).toBeGreaterThan(0);
      if (mode === "cpu")
        expect(
          counters(effective.path, "cpu.stat").nr_throttled,
        ).toBeGreaterThan(0);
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
      else if (mode === "interrupt")
        checked(tools.systemctl, [
          "--user",
          "kill",
          "--kill-whom=main",
          "--signal=SIGINT",
          session.unit,
        ]);
      else {
        const next = await launch({
          ...spec,
          argv: [binary, "-e", "console.log('RESTARTED')"],
        });
        expect(await next.exited).toBe(0);
      }
      await session.exited;
      expect(cgroupPids(effective.path)).toEqual([]);
    });
  }
});
