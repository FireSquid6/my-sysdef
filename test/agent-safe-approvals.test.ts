import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  createApprovalSession,
  terminalSafe,
  type Request,
} from "../scripts/agent-safe/approvals";
import { DescriptorPins } from "../scripts/agent-safe/approvals/descriptors";
import {
  createCapabilityAuthority,
  directoryGrantId,
  type CapabilityRequest,
} from "../scripts/agent-safe/approvals/capabilities";
import { tomlPersistence } from "../scripts/agent-safe/approvals/persistence";
import { serveRequestChannel } from "../scripts/agent-safe/approvals/channel";
import {
  startAccessRelay,
  createAccessPipeForwarder,
} from "../scripts/agent-safe/approvals/relay";
import { createAccessOperation } from "../scripts/agent-safe/approvals/operation";
import { PassThrough, type Readable, type Writable } from "node:stream";

const python = process.env.APPROVALS_PYTHON ?? "/usr/bin/python3";
const guestBun = process.env.APPROVALS_BUN ?? process.execPath;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function fixture(overrides: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "approval-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "launch"));
  fs.mkdirSync(path.join(root, "tree"));
  fs.writeFileSync(path.join(root, "file"), "hello λ\n");
  let clock = 1000;
  const session = createApprovalSession({
    session: "s1",
    client: "pi",
    project: "fixture",
    cwd: path.join(root, "launch"),
    home: path.join(root, "home"),
    baseline: [
      { path: path.join(root, "launch"), mode: "rw", recursive: true },
    ],
    python,
    now: () => clock,
    ...overrides,
  });
  cleanup.push(session.host.close);
  const input = (changes: Partial<Request> = {}): Request => ({
    session: "s1",
    nonce: "n1",
    path: "../file",
    mode: "ro",
    recursive: false,
    duration: "once",
    reason: "Need the fixture",
    ...changes,
  });
  const submit = (changes: Partial<Request> = {}) => {
    const result = session.request.submit(input(changes));
    expect(result.status).toBe("pending");
    return { session: "s1", id: result.id! };
  };
  return {
    root,
    ...session,
    input,
    submit,
    advance: (amount: number) => {
      clock += amount;
    },
  };
}

test("request-only surface, cwd-relative target, safe complete host prompt and once-only delivery", async () => {
  const fixtureState = fixture();
  expect(Object.keys(fixtureState.request).sort()).toEqual([
    "status",
    "submit",
    "take",
    "wait",
  ]);
  const binding = fixtureState.submit({ reason: "why\x1b[2J\u202e?" });
  expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
  const prompt = await fixtureState.host.prepare(binding);
  expect(prompt).toMatchObject({
    id: binding.id,
    session: "s1",
    client: "pi",
    project: "fixture",
    target: path.join(fixtureState.root, "file"),
    kind: "exact regular file",
    mode: "ro",
    duration: "one read",
    reason: "why\\u001b[2J\\u202e?",
  });
  expect(prompt!.warning).toContain("model");
  expect((await fixtureState.host.decide(binding, true)).status).toBe(
    "approved-one-time-read",
  );
  expect(fixtureState.request.take(binding).content).toBe("hello λ\n");
  expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
  expect((await fixtureState.host.decide(binding, true)).status).toBe(
    "unavailable",
  );
});

test("no existence or type inspection on request channel, including after host preparation", async () => {
  const fixtureState = fixture();
  for (const [nonce, target] of [
    ["a", "../file"],
    ["b", "../missing"],
    ["c", "../tree"],
  ]) {
    const binding = fixtureState.submit({ nonce, path: target });
    expect(fixtureState.request.status(binding).status).toBe("pending");
    await fixtureState.host.prepare(binding);
    expect(fixtureState.request.status(binding).status).toBe("pending");
    expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
  }
});

test("default deny: unprepared approval, cancellation, channel close and expiry", async () => {
  const fixtureState = fixture({ ttlMs: 10 });
  const unprepared = fixtureState.submit();
  expect((await fixtureState.host.decide(unprepared, true)).status).toBe(
    "unavailable",
  );
  const cancelled = fixtureState.submit({ nonce: "cancel" });
  expect((await fixtureState.host.decide(cancelled, false)).status).toBe(
    "denied",
  );
  const expired = fixtureState.submit({ nonce: "expire" });
  await fixtureState.host.prepare(expired);
  fixtureState.advance(10);
  expect((await fixtureState.host.decide(expired, true)).status).toBe(
    "expired",
  );
  const closed = fixtureState.submit({ nonce: "close" });
  fixtureState.host.close();
  expect(fixtureState.request.status(closed).status).toBe("unavailable");
});

test("dedup is canonical, mismatched replay and cross-session binding never authorize", async () => {
  const fixtureState = fixture();
  const binding = fixtureState.submit();
  expect(
    fixtureState.request.submit(
      fixtureState.input({ path: path.join(fixtureState.root, "file") }),
    ).id,
  ).toBe(binding.id);
  expect(
    fixtureState.request.submit(fixtureState.input({ reason: "changed" }))
      .status,
  ).toBe("denied");
  expect(
    fixtureState.request.submit(fixtureState.input({ session: "other" }))
      .status,
  ).toBe("denied");
  const other = { ...binding, session: "other" };
  expect(await fixtureState.host.prepare(other)).toBeUndefined();
  expect((await fixtureState.host.decide(other, true)).status).toBe(
    "unavailable",
  );
  expect(fixtureState.request.status(other).status).toBe("unavailable");
  await fixtureState.host.prepare(binding);
  await fixtureState.host.decide(binding, true);
  expect(fixtureState.request.take(other)).not.toHaveProperty("content");
  expect(fixtureState.request.take(binding).content).toBe("hello λ\n");
});

test("bounded request rate, total session capacity and metadata-only bounded audit", () => {
  const fixtureState = fixture({ capacity: 3, perMinute: 2 });
  fixtureState.submit({ reason: "SECRET-REASON" });
  fixtureState.submit({ nonce: "n2" });
  expect(
    fixtureState.request.submit(fixtureState.input({ nonce: "n3" })).status,
  ).toBe("denied");
  fixtureState.advance(60_000);
  fixtureState.submit({ nonce: "n3" });
  fixtureState.advance(60_000);
  expect(
    fixtureState.request.submit(fixtureState.input({ nonce: "n4" })).status,
  ).toBe("denied");
  const audit = fixtureState.host.audit();
  expect(audit.length).toBeLessThanOrEqual(3);
  expect(JSON.stringify(audit)).not.toContain("SECRET");
  expect(JSON.stringify(audit)).not.toContain(fixtureState.root);
  expect(Object.keys(audit[0]).sort()).toEqual(["at", "id", "status"]);
});

for (const replacement of [
  "file",
  "symlink",
  "parent",
  "parent-rename",
] as const) {
  test(`real descriptors reject target substitution: ${replacement}`, async () => {
    const fixtureState = fixture();
    const target = path.join(fixtureState.root, "tree", "nested");
    fs.writeFileSync(target, "original");
    const binding = fixtureState.submit({ path: target });
    await fixtureState.host.prepare(binding);
    if (replacement === "parent" || replacement === "parent-rename") {
      fs.renameSync(
        path.dirname(target),
        path.join(fixtureState.root, "old-tree"),
      );
      if (replacement === "parent") {
        fs.mkdirSync(path.dirname(target));
        fs.writeFileSync(target, "attacker");
      }
    } else {
      fs.renameSync(target, target + ".old");
      if (replacement === "symlink") fs.symlinkSync(target + ".old", target);
      else fs.writeFileSync(target, "attacker");
    }
    expect((await fixtureState.host.decide(binding, true)).status).toBe(
      "unavailable",
    );
    expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
  });
}

test("symlink final/intermediate paths, FIFO and socket are not accepted as regular files", async () => {
  const fixtureState = fixture();
  fs.symlinkSync(
    path.join(fixtureState.root, "file"),
    path.join(fixtureState.root, "link"),
  );
  fs.symlinkSync(
    path.join(fixtureState.root, "tree"),
    path.join(fixtureState.root, "tree-link"),
  );
  const result = Bun.spawnSync([
    python,
    "-c",
    "import os,socket,sys; os.mkfifo(sys.argv[1]); s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[2])",
    path.join(fixtureState.root, "fifo"),
    path.join(fixtureState.root, "socket"),
  ]);
  expect(result.exitCode).toBe(0);
  for (const target of ["link", "tree-link/nested", "fifo", "socket"]) {
    const binding = fixtureState.submit({
      nonce: target.replaceAll("/", "_"),
      path: "../" + target,
    });
    await fixtureState.host.prepare(binding);
    expect((await fixtureState.host.decide(binding, true)).status).toBe(
      "unavailable",
    );
  }
});

for (const [name, bytes, accepted] of [
  ["utf8", Buffer.from("valid 日本語\n"), true],
  ["invalid", Buffer.from([0xc3, 0x28]), false],
  ["binary", Buffer.from([0, 1, 2]), false],
  ["limit", Buffer.alloc(1048576, 97), true],
  ["oversize", Buffer.alloc(1048577, 97), false],
  ["empty", Buffer.alloc(0), true],
] as const) {
  test(`one-time read ${name}`, async () => {
    const fixtureState = fixture();
    fs.writeFileSync(path.join(fixtureState.root, "file"), bytes);
    const binding = fixtureState.submit();
    await fixtureState.host.prepare(binding);
    expect((await fixtureState.host.decide(binding, true)).status).toBe(
      accepted ? "approved-one-time-read" : "unavailable",
    );
    const result = fixtureState.request.take(binding);
    if (accepted) expect(result.content).toBe(bytes.toString("utf8"));
    else expect(result).not.toHaveProperty("content");
  });
}

test("session grants retain exact modes and baseline snapshot; config changes cannot widen", async () => {
  const original = [
    { path: "/baseline/exact", mode: "ro" as const, recursive: true },
  ];
  const fixtureState = fixture({ baseline: original });
  original[0].path = "/";
  const binding = fixtureState.submit({
    path: "../tree",
    recursive: true,
    duration: "session",
    mode: "rw",
  });
  const prompt = await fixtureState.host.prepare(binding);
  expect(prompt!.kind).toBe("recursive directory");
  expect((await fixtureState.host.decide(binding, true)).status).toBe(
    "approved-session-grant-pending-restart",
  );
  expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
  const plan = await fixtureState.host.restartPlan();
  expect(plan).toEqual({
    session: "s1",
    baseline: [{ path: "/baseline/exact", mode: "ro", recursive: true }],
    requests: [
      {
        id: binding.id,
        path: path.join(fixtureState.root, "tree"),
        mode: "rw",
        recursive: true,
      },
    ],
    grants: [
      {
        path: path.join(fixtureState.root, "tree"),
        mode: "rw",
        recursive: true,
      },
    ],
  });
  plan.baseline[0].path = "/changed";
  plan.requests[0].id = "forged";
  expect((await fixtureState.host.restartPlan()).requests[0].id).toBe(
    binding.id,
  );
  expect((await fixtureState.host.restartPlan()).baseline[0].path).toBe(
    "/baseline/exact",
  );
  fs.renameSync(
    path.join(fixtureState.root, "tree"),
    path.join(fixtureState.root, "old"),
  );
  fs.mkdirSync(path.join(fixtureState.root, "tree"));
  await expect(fixtureState.host.restartPlan()).rejects.toThrow();
});

test("explicit recursive directory required; file grants ro/rw remain exact", async () => {
  const fixtureState = fixture();
  const wrong = fixtureState.submit({ path: "../tree", duration: "session" });
  await fixtureState.host.prepare(wrong);
  expect((await fixtureState.host.decide(wrong, true)).status).toBe(
    "unavailable",
  );
  const exact = fixtureState.submit({
    nonce: "exact",
    duration: "session",
    mode: "rw",
  });
  await fixtureState.host.prepare(exact);
  expect((await fixtureState.host.decide(exact, true)).status).toBe(
    "approved-session-grant-pending-restart",
  );
  expect((await fixtureState.host.restartPlan()).grants[0]).toMatchObject({
    mode: "rw",
    recursive: false,
  });
});

test("ambiguous nested/exact grants and protected paths denied without stat", async () => {
  const fixtureState = fixture({ perMinute: 128 });
  for (const target of [
    "/",
    "/home",
    "/tmp",
    path.join(fixtureState.root, "home"),
    "/dev/null",
    "/proc/self/fd/1",
    "/etc/shadow",
    "/run/user/123",
    path.join(fixtureState.root, "home/.pi/auth.json"),
    path.join(fixtureState.root, "launch/child"),
    path.join(fixtureState.root, "launch"),
    fixtureState.root,
  ]) {
    expect(
      fixtureState.request.submit(
        fixtureState.input({ nonce: "protected", path: target }),
      ).status,
    ).toBe("denied");
  }
  const binding = fixtureState.submit({
    path: "../tree",
    duration: "session",
    recursive: true,
  });
  await fixtureState.host.prepare(binding);
  await fixtureState.host.decide(binding, true);
  expect(
    fixtureState.request.submit(
      fixtureState.input({
        nonce: "overlap",
        path: "../tree/child",
        mode: "rw",
        duration: "session",
      }),
    ).status,
  ).toBe("denied");
});

test("concurrently pending overlapping approvals cannot both become grants", async () => {
  const fixtureState = fixture();
  fs.writeFileSync(path.join(fixtureState.root, "tree/file"), "nested");
  const outer = fixtureState.submit({
    path: "../tree",
    recursive: true,
    duration: "session",
  });
  const inner = fixtureState.submit({
    nonce: "inner",
    path: "../tree/file",
    duration: "session",
  });
  await fixtureState.host.prepare(outer);
  await fixtureState.host.prepare(inner);
  expect((await fixtureState.host.decide(outer, true)).status).toBe(
    "approved-session-grant-pending-restart",
  );
  expect((await fixtureState.host.decide(inner, true)).status).toBe(
    "unavailable",
  );
});

test("invalid wire data including attempted approval and widening modes rejected", () => {
  const fixtureState = fixture();
  for (const data of [
    null,
    [],
    { op: "approve", session: "s1" },
    { ...fixtureState.input(), approve: true },
    fixtureState.input({ recursive: true }),
    fixtureState.input({ mode: "rw" }),
    fixtureState.input({ path: "\x1b[2J" }),
    fixtureState.input({ reason: "x".repeat(513) }),
  ]) {
    expect(fixtureState.request.submit(data).status).toBe("denied");
  }
  expect(terminalSafe("\x00\x1b\x7f\x9b\u2028\u2066")).toBe(
    "\\u0000\\u001b\\u007f\\u009b\\u2028\\u2066",
  );
});

test("expiry during asynchronous read discards content using fake clock", async () => {
  const fixtureState = fixture({ ttlMs: 10 });
  const binding = fixtureState.submit();
  await fixtureState.host.prepare(binding);
  const decision = fixtureState.host.decide(binding, true);
  fixtureState.advance(10);
  expect((await decision).status).toBe("expired");
  expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
});

test("worker channel startup failure makes pending requests unavailable", async () => {
  const fixtureState = fixture({ python: "/nonexistent/agent-safe-python" });
  const binding = fixtureState.submit();
  await fixtureState.host.prepare(binding);
  expect(fixtureState.request.status(binding).status).toBe("unavailable");
  expect(fixtureState.request.take(binding)).not.toHaveProperty("content");
  await expect(fixtureState.host.restartPlan()).rejects.toThrow();
});

test("a new session has no inherited grants or replay authority", async () => {
  const first = fixture();
  const binding = first.submit({
    path: "../tree",
    duration: "session",
    recursive: true,
  });
  await first.host.prepare(binding);
  await first.host.decide(binding, true);
  const second = fixture({ session: "s2" });
  expect(second.request.status({ session: "s2", id: binding.id }).status).toBe(
    "unavailable",
  );
  expect((await second.host.restartPlan()).grants).toEqual([]);
});

test("descriptor worker failure never falls back to realpath/reopen", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "approval-worker-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const pins = new DescriptorPins(python);
  cleanup.push(() => pins.close());
  fs.writeFileSync(path.join(root, "file"), "data");
  const pin = await pins.pin(path.join(root, "file"), false);
  const worker = Reflect.get(pins, "child");
  expect(worker.exitCode).toBeNull();
  const closed = pins.close();
  expect(pins.close()).toBe(closed);
  await closed;
  expect(worker.exitCode !== null || worker.signalCode !== null).toBe(true);
  expect(worker.stdin.destroyed).toBe(true);
  await expect(pins.read(pin)).rejects.toThrow();
});

test("session-only bootstrap transfers retained objects to authenticated worker before exec", async () => {
  const fixtureState = fixture();
  const binding = fixtureState.submit({ duration: "session" });
  await fixtureState.host.prepare(binding);
  await fixtureState.host.decide(binding, true);
  const directory = path.join(fixtureState.root, "bootstrap");
  fs.mkdirSync(directory, { mode: 0o700 });
  const ticket = "a".repeat(64);
  const worker = spawn(
    python,
    [
      "-I",
      "-B",
      "-c",
      String.raw`
import os,sys
sys.path.insert(0, sys.argv[4])
from pinned import receive_grants
sys.stdin.readline()
expected = [{'path':sys.argv[3],'mode':'ro','recursive':False}]
received = receive_grants(expected, 's1', {'directory':os.path.dirname(sys.argv[1]),'token':sys.argv[2],'session':'s1'})
assert len(received)==1
held = received[sys.argv[3]]
with open('/proc/self/fd/'+str(held)) as source: assert source.read()=='hello λ\n'
os.close(held)
print('pinned bootstrap verified')
`,
      path.join(directory, "approvals.sock"),
      ticket,
      path.join(fixtureState.root, "file"),
      path.resolve("scripts/agent-safe/linux"),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  cleanup.push(() => worker.kill());
  let output = "";
  let errors = "";
  worker.stdout.on("data", (chunk) => {
    output += chunk;
  });
  worker.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const exited = new Promise<number | null>((resolve) =>
    worker.on("close", resolve),
  );
  const transfer = fixtureState.host.transferGrants({
    directory,
    workerPid: worker.pid!,
    token: ticket,
    requestIds: [binding.id],
  });
  await transfer.ready;
  worker.stdin.end("go\n");
  await transfer.complete;
  const exitCode = await exited;
  expect(errors).toBe("");
  expect(exitCode).toBe(0);
  expect(output).toContain("pinned bootstrap verified");
  expect(fs.existsSync(path.join(directory, "approvals.sock"))).toBe(false);
  expect(() =>
    fixtureState.host.transferGrants({
      directory,
      workerPid: process.pid,
      token: ticket,
      requestIds: [binding.id],
    }),
  ).toThrow();
});

test("retained grant transfer rejects stale or substituted authoritative request IDs", async () => {
  const fixtureState = fixture();
  const first = fixtureState.submit({ duration: "session" });
  await fixtureState.host.prepare(first);
  await fixtureState.host.decide(first, true);
  const original = await fixtureState.host.restartPlan();
  const second = fixtureState.submit({
    nonce: "second",
    path: "../tree",
    duration: "session",
    recursive: true,
  });
  await fixtureState.host.prepare(second);
  await fixtureState.host.decide(second, true);
  const parameters = {
    directory: "/nonexistent/approval-bootstrap",
    workerPid: process.pid,
    token: "c".repeat(64),
  };
  expect(() =>
    fixtureState.host.transferGrants({
      ...parameters,
      requestIds: original.requests.map((entry) => entry.id),
    }),
  ).toThrow("Approved request snapshot changed");
  expect(() =>
    fixtureState.host.transferGrants({
      ...parameters,
      requestIds: [first.id, first.id],
    }),
  ).toThrow("Approved request snapshot changed");
  expect(() =>
    fixtureState.host.transferGrants({
      ...parameters,
      requestIds: [second.id, first.id],
    }),
  ).toThrow("Approved request snapshot changed");
  expect(
    (await fixtureState.host.restartPlan()).requests.map((entry) => entry.id),
  ).toEqual([first.id, second.id]);
});

function capabilityFixture(options: Record<string, unknown> = {}) {
  const files = fixture();
  let clock = 0;
  const root = path.join(files.root, "launch");
  const authority = createCapabilityAuthority({
    session: "s1",
    account: "operator",
    client: "pi",
    project: "fixture",
    root,
    now: () => clock,
    directoryGrants: [],
    ...options,
  });
  cleanup.push(authority.host.close);
  const input = (
    changes: Partial<CapabilityRequest> = {},
  ): CapabilityRequest => ({
    session: "s1",
    account: "operator",
    repository: "Owner/repo",
    group: "issues",
    exact: '{"kind":"issue.create","title":"fixture"}',
    durations: ["once", "session", "directory"],
    capability: "issues",
    reason: "Need an issue",
    ...changes,
  });
  const binding = () => ({ session: "s1", id: authority.host.pending()[0].id });
  return {
    ...authority,
    input,
    binding,
    root,
    advance: (amount: number) => {
      clock += amount;
    },
  };
}

function persistenceFixture(project: string | null = "work") {
  const files = fixture();
  const home = path.join(files.root, "home");
  const root = path.join(files.root, "launch");
  fs.mkdirSync(path.join(home, ".config/agent-safe"), {
    recursive: true,
    mode: 0o700,
  });
  const configPath = path.join(home, ".config/agent-safe/config.toml");
  const inherited = path.join(files.root, "inherited");
  fs.mkdirSync(inherited);
  const content = `# preserve this comment\n[github]\nenabled = true\ndirectory_grants = [{root=${JSON.stringify(inherited)}, repository="Owner/other", capabilities=["read"]}]\n${project ? `\n[projects.work]\nroots=[${JSON.stringify(root)}]\nprofile="base"\n\n[projects.work.limits.linux_hard]\ntasks_max=128 # preserve budget\n` : ""}`;
  fs.writeFileSync(configPath, content, { mode: 0o600 });
  const adapter = tomlPersistence({ python, home, configPath, root, project });
  return { ...files, home, root, configPath, content, adapter };
}

test("capability once is not replayed, session exact grants revoke, cross-session and account denied", async () => {
  const fixtureState = capabilityFixture();
  const first = fixtureState.authority.authorize(fixtureState.input());
  const binding = fixtureState.binding();
  const prompt = await fixtureState.host.prepare(binding);
  expect(prompt).toMatchObject({
    root: fixtureState.root,
    account: "operator",
    repository: "owner/repo",
    capability: "issues",
  });
  expect(prompt!.durations).toEqual(["once", "session"]);
  expect(await fixtureState.host.decide(binding, "once")).toBe(true);
  expect(await first).toBe(true);
  expect(await fixtureState.host.decide(binding, "once")).toBe(false);
  const second = fixtureState.authority.authorize(fixtureState.input());
  const next = fixtureState.binding();
  expect(next.id).not.toBe(binding.id);
  await fixtureState.host.prepare(next);
  expect(await fixtureState.host.decide(next, "session")).toBe(true);
  expect(await second).toBe(true);
  expect(await fixtureState.authority.authorize(fixtureState.input())).toBe(
    true,
  );
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input({ session: "s2" }),
    ),
  ).toBe(false);
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input({ account: "other" }),
    ),
  ).toBe(false);
  const listed = await fixtureState.authority.list("s1");
  expect(listed.length).toBe(1);
  await fixtureState.authority.revoke("s1", listed[0].id);
  expect(await fixtureState.authority.list("s1")).toEqual([]);
  const afterRevoke = fixtureState.authority.authorize(fixtureState.input());
  fixtureState.host.close();
  expect(await afterRevoke).toBe(false);
});

test("capability channel abort denies pending decisions and pre-aborted cached authorization", async () => {
  const fixtureState = capabilityFixture();
  const cancelled = new AbortController();
  cancelled.abort();
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input(),
      cancelled.signal,
    ),
  ).toBe(false);
  const active = new AbortController();
  const pending = fixtureState.authority.authorize(
    fixtureState.input(),
    active.signal,
  );
  const binding = fixtureState.binding();
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input(),
      new AbortController().signal,
    ),
  ).toBe(false);
  active.abort();
  expect(await pending).toBe(false);
  expect(await fixtureState.host.decide(binding, "session")).toBe(false);
  expect(await fixtureState.authority.list("s1")).toEqual([]);
  const approved = fixtureState.authority.authorize(fixtureState.input());
  const next = fixtureState.binding();
  await fixtureState.host.prepare(next);
  await fixtureState.host.decide(next, "session");
  expect(await approved).toBe(true);
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input(),
      cancelled.signal,
    ),
  ).toBe(false);
});

test("capability cancellation during config preview cannot persist a later host decision", async () => {
  let releasePreview!: (value: unknown) => void;
  const preview = new Promise<unknown>((resolve) => {
    releasePreview = resolve;
  });
  let commits = 0;
  const fixtureState = capabilityFixture({
    persistence: {
      preview: () => preview,
      commit: async () => {
        commits++;
      },
      revoke: async () => {},
    },
  });
  const controller = new AbortController();
  const pending = fixtureState.authority.authorize(
    fixtureState.input(),
    controller.signal,
  );
  const binding = fixtureState.binding();
  const preparing = fixtureState.host.prepare(binding);
  controller.abort();
  releasePreview({ fingerprint: "fixture" });
  expect(await preparing).toBeUndefined();
  expect(await pending).toBe(false);
  expect(await fixtureState.host.decide(binding, "directory")).toBe(false);
  expect(commits).toBe(0);
  expect(await fixtureState.authority.list("s1")).toEqual([]);
});

test("capability timeout/dedup/rate/capacity and metadata logs use fake clock", async () => {
  const fixtureState = capabilityFixture({
    ttlMs: 10,
    perMinute: 1,
    capacity: 2,
  });
  const first = fixtureState.authority.authorize(fixtureState.input());
  const duplicate = fixtureState.authority.authorize(fixtureState.input());
  expect(fixtureState.host.pending().length).toBe(1);
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input({ exact: "other" }),
    ),
  ).toBe(false);
  fixtureState.advance(10);
  fixtureState.host.tick();
  expect(await first).toBe(false);
  expect(await duplicate).toBe(false);
  expect(JSON.stringify(fixtureState.host.audit())).not.toContain(
    "issue.create",
  );
  fixtureState.advance(60_000);
  const second = fixtureState.authority.authorize(
    fixtureState.input({ exact: "second" }),
  );
  fixtureState.host.close();
  expect(await second).toBe(false);
});

test("protected/default operations stay once-only and workflows never persist", async () => {
  const fixtureState = capabilityFixture();
  for (const group of ["default_branch_update", "workflow_definition_push"]) {
    const decision = fixtureState.authority.authorize(
      fixtureState.input({ group, exact: group, capability: null }),
    );
    const binding = fixtureState.binding();
    const prompt = await fixtureState.host.prepare(binding);
    expect(prompt!.durations).toEqual(
      group === "default_branch_update" ? ["once"] : ["once", "session"],
    );
    expect(
      await fixtureState.host.decide(
        binding,
        group === "default_branch_update" ? "session" : "directory",
      ),
    ).toBe(false);
    expect(await decision).toBe(false);
  }
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input({ capability: "read" }),
    ),
  ).toBe(false);
});

test("directory snapshot exact root/repo/capability only, never all writes or default updates", async () => {
  const fixtureState = capabilityFixture();
  const authority = createCapabilityAuthority({
    session: "s1",
    account: "operator",
    client: "pi",
    project: "fixture",
    root: fixtureState.root,
    now: () => 0,
    directoryGrants: [
      {
        root: fixtureState.root,
        repository: "Owner/repo",
        capabilities: ["issues"],
      },
      {
        root: "/elsewhere",
        repository: "Owner/repo",
        capabilities: ["pull_requests"],
      },
    ],
  });
  cleanup.push(authority.host.close);
  expect(
    await authority.authority.authorize(
      fixtureState.input({ exact: "another issue" }),
    ),
  ).toBe(true);
  const other = authority.authority.authorize(
    fixtureState.input({ repository: "Owner/other" }),
  );
  const pull = authority.authority.authorize(
    fixtureState.input({ group: "pull_requests", capability: "pull_requests" }),
  );
  const protectedOperation = authority.authority.authorize(
    fixtureState.input({ group: "default_branch_update", capability: null }),
  );
  expect(authority.host.pending().length).toBe(3);
  authority.host.close();
  expect(await other).toBe(false);
  expect(await pull).toBe(false);
  expect(await protectedOperation).toBe(false);
});

test("real TOML matched-project commit preserves comments/settings and revoke removes only capability", async () => {
  const fixtureState = persistenceFixture();
  const preview = await fixtureState.adapter.preview();
  expect(fs.readFileSync(fixtureState.configPath, "utf8")).toBe(
    fixtureState.content,
  );
  expect(preview).toMatchObject({
    scope: "projects.work.github.directory_grants",
  });
  await fixtureState.adapter.commit(preview, {
    root: fixtureState.root,
    repository: "Owner/repo",
    capability: "issues",
  });
  let updated = fs.readFileSync(fixtureState.configPath, "utf8");
  expect(updated).toContain("# preserve this comment");
  expect(updated).toContain("# preserve budget");
  expect(updated).toContain("[projects.work.github]");
  expect(fs.statSync(fixtureState.configPath).mode & 0o777).toBe(0o600);
  expect(
    fs.statSync(
      path.join(fixtureState.home, ".config/agent-safe/approvals.lock"),
    ).mode & 0o777,
  ).toBe(0o600);
  const parse = () =>
    Bun.spawnSync([
      python,
      "-I",
      "-c",
      "import json,sys,tomllib; print(json.dumps(tomllib.load(open(sys.argv[1],'rb'))))",
      fixtureState.configPath,
    ]);
  let document = JSON.parse(parse().stdout.toString());
  expect(document.github.directory_grants).toHaveLength(1);
  expect(document.projects.work.github.directory_grants).toHaveLength(2);
  expect(document.projects.work.limits.linux_hard.tasks_max).toBe(128);
  const second = await fixtureState.adapter.preview();
  await fixtureState.adapter.commit(second, {
    root: fixtureState.root,
    repository: "Owner/repo",
    capability: "pull_requests",
  });
  const removal = await fixtureState.adapter.preview();
  await fixtureState.adapter.revoke(
    removal,
    directoryGrantId(fixtureState.root, "Owner/repo", "issues"),
  );
  document = JSON.parse(parse().stdout.toString());
  expect(
    document.projects.work.github.directory_grants[1].capabilities,
  ).toEqual(["pull_requests"]);
  await fixtureState.adapter.revoke(
    await fixtureState.adapter.preview(),
    directoryGrantId(fixtureState.root, "Owner/repo", "pull_requests"),
  );
  document = JSON.parse(parse().stdout.toString());
  expect(document.projects.work.github.directory_grants).toHaveLength(1);
  expect(document.github.directory_grants).toHaveLength(1);
});

test("TOML global scope and host-only directory decision change exactly authorized grant", async () => {
  const persisted = persistenceFixture(null);
  const fixtureState = capabilityFixture({
    root: persisted.root,
    persistence: persisted.adapter,
  });
  const before = fs.readFileSync(persisted.configPath, "utf8");
  const authorized = fixtureState.authority.authorize(fixtureState.input());
  const binding = fixtureState.binding();
  const prompt = await fixtureState.host.prepare(binding);
  expect(prompt!.durations).toContain("directory");
  expect(fs.readFileSync(persisted.configPath, "utf8")).toBe(before);
  expect(await fixtureState.host.decide(binding, "directory")).toBe(true);
  expect(await authorized).toBe(true);
  expect(
    await fixtureState.authority.authorize(
      fixtureState.input({ exact: "different issue" }),
    ),
  ).toBe(true);
  const listed = await fixtureState.authority.list("s1");
  expect(listed).toHaveLength(1);
  await fixtureState.authority.revoke("s1", listed[0].id);
  expect(fs.readFileSync(persisted.configPath, "utf8")).not.toContain(
    'repository = "Owner/repo"',
  );
});

for (const change of [
  "inode",
  "content",
  "symlink",
  "parent",
  "parent-inode",
  "parent-symlink",
  "lock-symlink",
  "mode",
  "invalid",
] as const) {
  test(`trusted TOML rejects ${change} drift without overwriting it`, async () => {
    const fixtureState = persistenceFixture();
    const preview = await fixtureState.adapter.preview();
    if (change === "inode" || change === "symlink") {
      fs.renameSync(fixtureState.configPath, fixtureState.configPath + ".old");
      if (change === "symlink")
        fs.symlinkSync(
          fixtureState.configPath + ".old",
          fixtureState.configPath,
        );
      else
        fs.writeFileSync(fixtureState.configPath, fixtureState.content, {
          mode: 0o600,
        });
    } else if (change === "parent-inode" || change === "parent-symlink") {
      const parent = path.dirname(fixtureState.configPath);
      fs.renameSync(parent, parent + ".old");
      if (change === "parent-symlink") fs.symlinkSync(parent + ".old", parent);
      else {
        fs.mkdirSync(parent, { mode: 0o700 });
        fs.renameSync(
          path.join(parent + ".old", "config.toml"),
          fixtureState.configPath,
        );
      }
    } else if (change === "lock-symlink") {
      const lock = path.join(
        path.dirname(fixtureState.configPath),
        "approvals.lock",
      );
      fs.unlinkSync(lock);
      fs.symlinkSync(fixtureState.configPath, lock);
    } else if (change === "parent")
      fs.chmodSync(path.dirname(fixtureState.configPath), 0o755);
    else if (change === "mode") fs.chmodSync(fixtureState.configPath, 0o644);
    else
      fs.writeFileSync(
        fixtureState.configPath,
        change === "invalid"
          ? "[[invalid"
          : fixtureState.content + "\n# drift\n",
      );
    const before = fs.readFileSync(fixtureState.configPath, "utf8");
    await expect(
      fixtureState.adapter.commit(preview, {
        root: fixtureState.root,
        repository: "Owner/repo",
        capability: "issues",
      }),
    ).rejects.toThrow();
    expect(fs.readFileSync(fixtureState.configPath, "utf8")).toBe(before);
  });
}

test("trusted TOML refuses lock contention with explicit process synchronization", async () => {
  const fixtureState = persistenceFixture();
  const preview = await fixtureState.adapter.preview();
  const locker = spawn(
    python,
    [
      "-I",
      "-B",
      "-c",
      "import fcntl,os,sys; fd=os.open(sys.argv[1],os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX); print('locked',flush=True); sys.stdin.readline(); os.close(fd)",
      path.join(path.dirname(fixtureState.configPath), "approvals.lock"),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  cleanup.push(() => locker.kill());
  await new Promise<void>((resolve) =>
    locker.stdout.once("data", () => resolve()),
  );
  await expect(
    fixtureState.adapter.commit(preview, {
      root: fixtureState.root,
      repository: "owner/repo",
      capability: "issues",
    }),
  ).rejects.toThrow();
  const finished = new Promise<number | null>((resolve) =>
    locker.on("close", resolve),
  );
  locker.stdin.end("release\n");
  expect(await finished).toBe(0);
  expect(fs.readFileSync(fixtureState.configPath, "utf8")).toBe(
    fixtureState.content,
  );
});

test("request-only pipe parser cannot route host approval verbs, cross-session, or oversized frames", async () => {
  const fixtureState = fixture();
  const input = new PassThrough();
  const output = new PassThrough();
  let received = "";
  output.on("data", (chunk) => {
    received += chunk;
  });
  serveRequestChannel(
    input,
    output,
    "s1",
    fixtureState.request,
    fixtureState.host.close,
  );
  input.write(
    JSON.stringify({ op: "approve", session: "s1", approve: true }) + "\n",
  );
  input.write(
    JSON.stringify({
      op: "request",
      session: "other",
      request: fixtureState.input(),
    }) + "\n",
  );
  const binding = fixtureState.submit();
  expect(
    received
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).status),
  ).toEqual(["denied", "denied"]);
  input.write("x".repeat(16385));
  expect(fixtureState.request.status(binding).status).toBe("unavailable");
});

test("real request_access CLI uses only inherited request pipes and waits for host decision", async () => {
  const fixtureState = fixture();
  const child = spawn(
    process.execPath,
    [
      path.resolve("scripts/agent-safe/approvals/request_access.ts"),
      "request",
      "--path",
      "../file",
      "--reason",
      "fixture",
    ],
    {
      env: {
        AGENT_SAFE_SESSION: "s1",
        AGENT_SAFE_REQUEST_FD: "3",
        AGENT_SAFE_RESPONSE_FD: "4",
      },
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    },
  );
  cleanup.push(() => child.kill());
  let result = "";
  child.stdout!.on("data", (data) => {
    result += data;
  });
  const finished = new Promise<number | null>((resolve) =>
    child.on("close", resolve),
  );
  serveRequestChannel(
    child.stdio[3] as Readable,
    child.stdio[4] as Writable,
    "s1",
    fixtureState.request,
    fixtureState.host.close,
  );
  const decision = new Promise<void>((resolve, reject) => {
    child.stdio[3]!.once("data", () => {
      void (async () => {
        const binding = fixtureState.host.pending()[0];
        await fixtureState.host.prepare(binding);
        await fixtureState.host.decide(binding, true);
        resolve();
      })().catch(reject);
    });
  });
  await decision;
  expect(await finished).toBe(0);
  expect(JSON.parse(result)).toMatchObject({
    status: "approved-one-time-read",
    content: "hello λ\n",
  });
});

test("request_access help is truthful without any session or request authority", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.resolve("scripts/agent-safe/approvals/request_access.ts"),
      "--help",
    ],
    { env: {} },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("--access read|write");
  expect(result.stdout.toString()).toContain("pending restart");
  expect(result.stdout.toString()).toContain("cannot approve");
});

for (const access of ["read", "write"] as const) {
  test(`real Bash descendant ${access} access uses loopback request-only relay, no inherited authority FDs`, async () => {
    const fixtureState = fixture();
    const launch = path.join(fixtureState.root, "launch");
    const marker = path.join(launch, "runtime-preload-ran");
    fs.writeFileSync(
      path.join(launch, "bunfig.toml"),
      'preload = ["./runtime-sentinel.ts"]\n',
    );
    fs.writeFileSync(
      path.join(launch, ".env"),
      "REQUEST_ACCESS_ENV_SENTINEL=poison\n",
    );
    fs.writeFileSync(
      path.join(launch, "runtime-sentinel.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, process.env.REQUEST_ACCESS_ENV_SENTINEL ?? "unset");`,
    );
    const positive = Bun.spawnSync(
      [
        guestBun,
        path.resolve("scripts/agent-safe/approvals/request_access.ts"),
        "--help",
      ],
      { cwd: launch, env: {} },
    );
    expect(positive.exitCode).toBe(0);
    expect(fs.readFileSync(marker, "utf8")).toBe("poison");
    fs.unlinkSync(marker);
    const safeEnvironment = Bun.spawnSync(
      [
        guestBun,
        "--no-env-file",
        "--config=/dev/null",
        "--eval",
        'if (process.env.REQUEST_ACCESS_ENV_SENTINEL) throw Error("project env loaded")',
      ],
      { cwd: launch, env: {} },
    );
    expect(safeEnvironment.exitCode).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    const requests = new PassThrough();
    const responses = new PassThrough();
    serveRequestChannel(
      requests,
      responses,
      "s1",
      fixtureState.request,
      fixtureState.host.close,
    );
    const forwarder = createAccessPipeForwarder(responses, requests);
    const relay = await startAccessRelay({
      session: "s1",
      forward: forwarder.forward,
    });
    cleanup.push(() => {
      forwarder.close();
      void relay.close();
    });
    const forged = await fetch(relay.url, {
      method: "POST",
      body: JSON.stringify({ op: "approve", session: "s1", approve: true }),
    });
    expect((await forged.json()).status).toBe("denied");
    const decision = new Promise<void>((resolve, reject) =>
      requests.once("data", () => {
        void (async () => {
          const binding = fixtureState.host.pending()[0];
          await fixtureState.host.prepare(binding);
          await fixtureState.host.decide(binding, true);
          resolve();
        })().catch(reject);
      }),
    );
    const child = spawn(
      "/bin/bash",
      [
        "-c",
        'test -z "$AGENT_SAFE_REQUEST_FD$AGENT_SAFE_RESPONSE_FD" && exec "$1" --no-env-file --config=/dev/null "$2" --path "$3" --access "$4" --reason fixture',
        "request-fixture",
        guestBun,
        path.resolve("scripts/agent-safe/approvals/request_access.ts"),
        path.join(fixtureState.root, "file"),
        access,
      ],
      {
        env: {
          AGENT_SAFE_SESSION: "s1",
          AGENT_SAFE_ACCESS_URL: relay.url,
          HTTP_PROXY: "http://invalid.fixture:1",
          HTTPS_PROXY: "http://invalid.fixture:1",
        },
        cwd: launch,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    cleanup.push(() => child.kill());
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const finished = new Promise<number | null>((resolve) =>
      child.on("close", resolve),
    );
    await Promise.race([
      decision,
      finished.then((code) => {
        throw Error(`CLI exited early ${code}: ${output} ${errors}`);
      }),
    ]);
    expect(await finished).toBe(0);
    expect(errors).toBe("");
    expect(fs.existsSync(marker)).toBe(false);
    const result = JSON.parse(output);
    expect(result.status).toBe(
      access === "read"
        ? "approved-one-time-read"
        : "approved-session-grant-pending-restart",
    );
    if (access === "read") expect(result.content).toBe("hello λ\n");
    else
      expect((await fixtureState.host.restartPlan()).grants[0].mode).toBe("rw");
    forwarder.close();
    await relay.close();
  });
}

test("generic host access callback has no approval verbs and abort defaults deny", async () => {
  const fixtureState = fixture();
  const operation = createAccessOperation(
    "s1",
    fixtureState.request,
    fixtureState.host.close,
  );
  const controller = new AbortController();
  const forged = await operation(
    Buffer.from(JSON.stringify({ op: "approve", session: "s1" })),
    controller.signal,
  );
  expect(JSON.parse(Buffer.from(forged).toString()).status).toBe("denied");
  const pending = operation(
    Buffer.from(
      JSON.stringify({
        op: "request",
        session: "s1",
        request: fixtureState.input(),
      }),
    ),
    controller.signal,
  );
  controller.abort();
  expect(JSON.parse(Buffer.from(await pending).toString()).status).toBe(
    "unavailable",
  );
});

test("FD relay starts on real os.pipe FIFOs and native descendants inherit neither authority pipe", async () => {
  const fixtureState = fixture();
  const bootstrap = path.join(fixtureState.root, "fifo-bootstrap.ts");
  fs.writeFileSync(
    bootstrap,
    `
import { fstatSync } from "node:fs";
import { startAccessRelayFd } from ${JSON.stringify(path.resolve("scripts/agent-safe/approvals/relay.ts"))};
const readFd = Number(process.argv[2]);
const writeFd = Number(process.argv[3]);
const identities = [readFd, writeFd].map(fd => { const info = fstatSync(fd); return [info.dev, info.ino]; });
const relay = await startAccessRelayFd({ session: "s1", readFd, writeFd });
try {
  const child = Bun.spawn([${JSON.stringify(python)}, "-I", "-B", "-c", ${JSON.stringify(String.raw`
import json,os,sys
for name in os.listdir('/proc/self/fd'):
    try: info=os.fstat(int(name))
    except OSError: continue
    assert [info.st_dev,info.st_ino] not in json.loads(sys.argv[1]), 'raw authority FIFO inherited'
os.execv(sys.argv[2], [sys.argv[2],sys.argv[3],'--path',sys.argv[4],'--access','read','--reason','fifo fixture'])
`)}, JSON.stringify(identities), ${JSON.stringify(guestBun)}, ${JSON.stringify(path.resolve("scripts/agent-safe/approvals/request_access.ts"))}, ${JSON.stringify(path.join(fixtureState.root, "file"))}], {
    env: { AGENT_SAFE_SESSION: "s1", AGENT_SAFE_ACCESS_URL: relay.url }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  const errors = await new Response(child.stderr).text();
  if (await child.exited) throw Error(errors || output);
  console.log(output.trim());
} finally { await relay.close(); }
`,
  );
  const harness = String.raw`
import json,os,subprocess,sys
request_read,request_write=os.pipe()
response_read,response_write=os.pipe()
child=subprocess.Popen([sys.argv[1],sys.argv[2],str(response_read),str(request_write)], pass_fds=(response_read,request_write), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=None)
os.close(response_read);os.close(request_write)
with os.fdopen(request_read,'rb') as requests:
    line=requests.readline(16385)
    if not line:
        output,errors=child.communicate()
        raise AssertionError((errors or b'').decode()+output.decode())
    assert line.endswith(b'\n') and len(line)<=16384, 'guest failed to issue request'
    sys.stdout.buffer.write(line);sys.stdout.buffer.flush()
    response=sys.stdin.buffer.readline(7*1048576+1)
    assert response.endswith(b'\n'), 'host response failed'
    view=memoryview(response)
    while view:
        count=os.write(response_write,view)
        assert count>0
        view=view[count:]
output,errors=child.communicate()
os.close(response_write)
assert child.returncode==0, (errors or b'').decode()
result=json.loads(output)
assert result['status']=='approved-one-time-read' and result['content']=='hello λ\n'
sys.stderr.write('real FIFO relay and native closure verified\n')
`;
  const child = spawn(
    python,
    ["-I", "-B", "-c", harness, guestBun, bootstrap],
    { detached: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  cleanup.push(() => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const finished = new Promise<number | null>((resolve) =>
    child.on("close", resolve),
  );
  serveRequestChannel(
    child.stdout,
    child.stdin,
    "s1",
    fixtureState.request,
    fixtureState.host.close,
  );
  const decision = new Promise<void>((resolve, reject) => {
    let received = "";
    const onRequest = (chunk: string) => {
      received += chunk;
      if (!received.includes("\n")) return;
      child.stdout.off("data", onRequest);
      void (async () => {
        const binding = fixtureState.host.pending()[0];
        await fixtureState.host.prepare(binding);
        await fixtureState.host.decide(binding, true);
        resolve();
      })().catch(reject);
    };
    child.stdout.on("data", onRequest);
  });
  await Promise.race([
    decision,
    finished.then((code) => {
      throw Error(`FIFO guest exited before request: ${code} ${errors}`);
    }),
  ]);
  expect(await finished).toBe(0);
  expect(errors).toBe("real FIFO relay and native closure verified\n");
});

test("real SO_PEERCRED host surface, private socket, session binding and SCM_RIGHTS proof", () => {
  const source = String.raw`
import array, importlib.util, json, os, socket, stat, subprocess, sys, tempfile
spec = importlib.util.spec_from_file_location('pins', sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory(prefix='approval-peer-') as root:
    os.chmod(root, 0o700)
    listener = module.host_listener(root)
    assert stat.S_IMODE(os.stat(root + '/approvals.sock').st_mode) == 0o600
    peer = module.HostPeer(os.getpid(), os.getuid())
    def connect(message):
        client = socket.socket(socket.AF_UNIX)
        client.connect(root + '/approvals.sock')
        client.sendall(json.dumps(message).encode() + b'\n')
        accepted, _ = listener.accept()
        return client, accepted
    client, accepted = connect({'session': 's1', 'id': 'r1', 'approve': True})
    assert peer.decision(accepted, 's1', 'r1') is True
    client.close(); accepted.close()
    client, accepted = connect({'session': 's1', 'id': 'r1', 'approve': True})
    original_clock = module.time.monotonic
    clock = iter([0, 6])
    module.time.monotonic = lambda: next(clock)
    try:
        peer.decision(accepted, 's1', 'r1')
        raise AssertionError('expired channel approved')
    except TimeoutError:
        pass
    finally:
        module.time.monotonic = original_clock
        client.close(); accepted.close()
    for message in [{'session': 'other', 'id': 'r1', 'approve': True}, {'session': 's1', 'id': 'wrong', 'approve': True}, {'session': 's1', 'id': 'r1', 'approve': 'true'}]:
        client, accepted = connect(message)
        try:
            peer.decision(accepted, 's1', 'r1')
            raise AssertionError('binding bypass')
        except PermissionError:
            pass
        client.close(); accepted.close()
    # A separate process can imitate every CLI field, but cannot imitate peer PID.
    child = subprocess.run([sys.executable, '-I', '-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(b\'{"session":"s1","id":"r1","approve":true}\\n\')', root + '/approvals.sock'], check=True)
    accepted, _ = listener.accept()
    try:
        peer.decision(accepted, 's1', 'r1')
        raise AssertionError('agent approved its own request')
    except PermissionError:
        pass
    accepted.close()
    client, accepted = connect({'session': 's1', 'id': 'r1', 'approve': True})
    client.close()
    accepted.recv(4096)
    try:
        peer.decision(accepted, 's1', 'r1')
        raise AssertionError('closed channel accepted')
    except PermissionError:
        pass
    accepted.close()
    peer.close(); listener.close()
    # Actual SCM_RIGHTS: same held inode, not an equivalent pathname string.
    target = root + '/file'
    with open(target, 'w') as output: output.write('held')
    pins = module.Pins()
    try:
        pins.pin('/dev/null', False)
        raise AssertionError('device accepted')
    except ValueError:
        pass
    os.mkdir(root + '/shared', 0o755)
    try:
        module.host_listener(root + '/shared')
        raise AssertionError('nonprivate host directory accepted')
    except PermissionError:
        pass
    token = pins.pin(target, False)['token']
    left, right = socket.socketpair()
    pins.transfer(token, left)
    data, ancillary, flags, address = right.recvmsg(1, socket.CMSG_SPACE(array.array('i').itemsize))
    descriptors = array.array('i'); descriptors.frombytes(ancillary[0][2])
    received = descriptors[0]
    assert os.fstat(received).st_ino == os.stat(target).st_ino
    os.rename(target, target + '.old')
    with open(target, 'w') as output: output.write('replacement')
    assert os.fstat(received).st_ino == os.stat(target + '.old').st_ino
    try:
        pins.verify(token)
        raise AssertionError('replaced inode accepted')
    except ValueError:
        pass
    os.close(received); left.close(); right.close(); pins.close(token)
print('host peer and descriptor transfer verified')
`;
  const result = Bun.spawnSync([
    python,
    "-I",
    "-B",
    "-c",
    source,
    path.resolve("scripts/agent-safe/approvals/pins.py"),
  ]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("verified");
});
