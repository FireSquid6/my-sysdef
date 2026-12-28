import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { groupAgentRows, agentTone, agentCount, nextSeenTurn } from "../mods/tty-agents/model.js";
import { agentTone as spacesTone, agentCount as spacesCount } from "../mods/tty-spaces/projects.js";
const source = await readFile(new URL("../mods/tty-agents/main.js", import.meta.url), "utf8");
const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));

function setup(overrides = {}) {
  const calls = [], tasks = [];
  let command;
  const deps = {
    View: class {}, props: () => ({}),
    run: (...args) => calls.push(args),
    localStorage: { getItem: () => null, removeItem() {} },
    nextCommand: () => command ? Promise.resolve(command).then(value => { command = null; return value; }) : new Promise(() => {}),
    nextSeenTurn, ...overrides,
  };
  const Agents = new Function(...Object.keys(deps), source.replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(deps));
  const view = new Agents();
  const cx = { timer: { every() {} }, spawn(fn) { tasks.push(fn(cx)); }, notify() {} };
  return { view, calls, cx, send(value) { command = value; } };
}

test("keeps main and worktree agents in separate groups under the same project", () => {
  const index = {
    s1: { key: "sysdef", name: "Sysdef", machine: null },
    "desktop/s2": { key: "sysdef", name: "Sysdef", machine: "desktop", worktreeKey: "sysdef:fix", worktreeName: "fix-sync" },
    s3: { key: "sysdef", name: "Sysdef", machine: null, worktreeKey: "sysdef:fix", worktreeName: "fix-sync" },
  };
  const a = { address: "desktop/t2", space: "desktop/s2" }, b = { address: "t1", space: "s1" };
  const fork = { address: "t3", space: "fork", space_name: "Sysdef" };
  const localWorktree = { address: "t4", space: "s3" };
  assert.deepEqual(groupAgentRows([a, b, fork, localWorktree], index, [null, "desktop"]), [
    { id: "sysdef", label: "Sysdef", machines: [{ machine: null, members: [b] }], children: [
      { id: "sysdef:fix", label: "fix-sync", machines: [{ machine: null, members: [localWorktree] }, { machine: "desktop", members: [a] }] },
    ] },
    { id: "space:fork", label: "Sysdef", machines: [{ machine: null, members: [fork] }], children: [] },
  ]);
});

test("Agents and Spaces agree on single and aggregate status colors", () => {
  const t = { ansi1: "red", ansi2: "green", ansi3: "yellow", ansi4: "blue", ansi5: "purple", muted: "gray" };
  for (const statuses of [[], ["idle"], ["working"], ["done"], ["blocked"], ["idle", "done"], ["working", "blocked"]]) {
    const agents = statuses.map(status => ({ status }));
    assert.equal(agentTone(agents, t), spacesTone(agents, t));
    assert.equal(agentCount(agents), spacesCount(agents));
  }
  const mixed = [{ status: "working" }, { status: "done", subagent: true }, { status: "blocked", subagent: true }];
  assert.equal(agentTone(mixed, t), "yellow");
  assert.equal(agentCount(mixed), "3/3");
});

test("focuses the first working agent in menu order, not the first idle agent", () => {
  const s = setup();
  s.view.navigationAgents = [
    { address: "idle", status: "idle" },
    { address: "minibox-one/t2", status: "working" },
    { address: "t3", status: "working" },
  ];
  s.view.focusWorking();
  assert.deepEqual(s.calls, [["agent.focus", { terminal: "minibox-one/t2" }]]);
});

test("falls back to the first menu agent when none are working", () => {
  const s = setup();
  s.view.navigationAgents = [{ address: "pinned", status: "done" }, { address: "blocked", status: "blocked" }];
  s.view.focusWorking();
  assert.deepEqual(s.calls, [["agent.focus", { terminal: "pinned" }]]);
});

test("does nothing for an empty or not-yet-rendered menu", () => {
  const s = setup(); s.view.focusWorking();
  s.view.navigationAgents = []; s.view.focusWorking();
  assert.deepEqual(s.calls, []);
});

test("Alt+U toggles the focused agent's completed turn through the shared core label", async () => {
  const address = "desktop/t2";
  assert.equal(keys["layout:tty"]["alt-u"], "tty-agents.toggle-unread");
  for (const [status, seen] of [["idle", 2], ["done", 3]]) {
    const requests = [];
    const s = setup({ agents: () => [{ address, status }], focused: () => ({ agent: address }),
      terminals: () => [{ address, state: "live", turn: 3 }],
      hc: async args => { requests.push(args); return { code: 0 }; },
    });
    s.send("toggle-unread");
    s.view.init({}, s.cx);
    await new Promise(setImmediate);
    assert.deepEqual(requests, [["label", address, `herdr.seen=${seen}`]]);
  }
});

test("unread never overrides working or blocked agents, ended terminals, or an unfinished first turn", () => {
  const live = { state: "live", turn: 1 };
  assert.equal(nextSeenTurn({ status: "idle" }, live), 0);
  assert.equal(nextSeenTurn({ status: "done" }, live), undefined, "the envelope is mark-only");
  for (const status of ["working", "blocked"]) assert.equal(nextSeenTurn({ status }, live, true), undefined);
  assert.equal(nextSeenTurn({ status: "idle" }, { ...live, turn: 0 }, true), undefined);
  assert.equal(nextSeenTurn({ status: "done" }, { ...live, state: "finished" }, true), undefined);
});

test("Alt+Shift+A command reaches the menu's focus handler", async () => {
  const s = setup();
  assert.equal(keys.global["alt-shift-a"], "tty-agents.focus-working");
  s.view.navigationAgents = [{ address: "t1", status: "working" }];
  s.send("focus-working"); s.view.init({}, s.cx);
  await new Promise(setImmediate);
  assert.deepEqual(s.calls, [["agent.focus", { terminal: "t1" }]]);
});
