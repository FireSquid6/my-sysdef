import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as model from "../mods/tty-spaces/projects.js";

const source = await readFile(new URL("../mods/tty-spaces/main.js", import.meta.url), "utf8");
const catalogue = JSON.parse(await readFile(new URL("../machines.json", import.meta.url), "utf8"));
const { originKey, groupProjects, machineOrder, agentTone, liveSessions } = model;
const checkout = (id, machine, name, branch = null) => ({
  w: { id, machine, name: branch ?? name, active: false },
  g: { name, origin: `github.com/me/${name}`, repo: `${machine}/${name}`, linked: Boolean(branch), branch },
});
const colors = { ansi1: "red", ansi2: "green", ansi3: "yellow", ansi4: "blue", ansi5: "purple", ansi6: "cyan", dim: "gray", muted: "gray", accent: "outline" };

function harness(rows) {
  function element() {
    const node = { nodes: [], attrs: {} };
    let proxy;
    proxy = new Proxy(node, { get(target, name) {
      if (name in target) return target[name];
      return (...args) => {
        if (name === "child") node.nodes.push(args[0]);
        else if (name === "children") node.nodes.push(...args[0]);
        else if (name === "when" && args[0]) args[1](proxy);
        else node.attrs[name] = args;
        return proxy;
      };
    } });
    return proxy;
  }
  const calls = [];
  const api = { ...model, View: class {}, div: element, svg: path => element().source(path), h_flex: element, v_flex: element,
    machines: () => [], shared: () => ({}), run: (cmd, { id }) => {
      calls.push([cmd, id]);
      for (const row of rows) row.w.active = row.w.id === id;
    } };
  const Spaces = new Function(...Object.keys(api), source.replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(api));
  const sidebar = new Spaces();
  sidebar.nav = { active: null, preferred: null, fallback: null, recent: {} };
  sidebar.remote = [];
  sidebar.localName = "deisslaptop";
  sidebar.catalogue = catalogue;
  sidebar.snapshot = () => {
    const projects = groupProjects(rows), online = [null, "desktop"];
    const project = projects.find(p => p.all.some(r => r.w.active));
    const row = project?.all.find(r => r.w.active);
    if (row) model.rememberSelection(sidebar.nav, project, row);
    return { projects, online, names: [...online, "mac-mini", "minibox-one"], project, row };
  };
  return { sidebar, calls };
}

function find(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node?.nodes ?? []) { const found = find(child, predicate); if (found) return found; }
}

test("Git origin matches SSH and HTTPS, but not forks or local paths", () => {
  const expected = "github.com/firesquid6/sysdef";
  for (const url of ["git@github.com:FireSquid6/Sysdef.git", "ssh://git@github.com/FireSquid6/Sysdef", "https://github.com/FireSquid6/Sysdef.git/"])
    assert.equal(originKey(url), expected);
  assert.notEqual(originKey("https://github.com/someone-else/Sysdef"), expected);
  assert.equal(originKey("/home/me/sysdef"), null);
  assert.equal(originKey("../sysdef"), null);
});

test("merge worktrees by branch within a project, including projects without a main checkout", () => {
  const one = checkout("a", null, "sysdef", "fix"), two = checkout("b", "desktop", "sysdef", "fix");
  const three = checkout("c", "desktop", "sysdef", "other"), fork = checkout("d", null, "sysdef", "fix");
  fork.g.origin = "github.com/someone-else/sysdef";
  const projects = groupProjects([one, two, three, fork]);
  assert.deepEqual(projects.map(p => p.children.map(c => [c.name, c.rows.map(r => r.w.id)])),
    [[['fix', ['a', 'b']], ['other', ['c']]], [['fix', ['d']]]]);
  assert.equal(projects[0].rows.length, 0);
  assert.deepEqual(projects[0].all, [one, two, three]);
  assert.deepEqual(machineOrder([null, "desktop", "deisslaptop", "minibox-one"], "mac-mini", catalogue),
    ["deisslaptop", "desktop", null, "minibox-one"]);
});

test("a fallback project switch never changes the preferred machine", () => {
  const rows = [checkout("s-l", null, "sysdef"), checkout("s-d", "desktop", "sysdef"), checkout("n-d", "desktop", "nanosync"),
    checkout("o-l", null, "ownhost"), checkout("o-d", "desktop", "ownhost")];
  rows[0].w.active = true;
  const { sidebar, calls } = harness(rows);
  sidebar.cycle(false, 1);
  sidebar.cycle(false, 1);
  assert.deepEqual(calls, [["space.select", "n-d"], ["space.select", "o-l"]]);
  sidebar.cycle(true, 1);
  sidebar.cycle(false, 1);
  assert.deepEqual(calls.slice(2), [["space.select", "o-d"], ["space.select", "s-d"]]);
});

test("project cycling visits each worktree in sidebar order before the next project", () => {
  const rows = [checkout("n-l", null, "nanosync"), checkout("n-d", "desktop", "nanosync"),
    checkout("w-d", "desktop", "nanosync", "blood-rewrite"), checkout("g-l", null, "gallium"),
    checkout("g-d", "desktop", "gallium"), checkout("worktree-only", null, "sysdef", "fix")];
  rows[0].w.active = true;
  const { sidebar, calls } = harness(rows);
  for (const delta of [1, 1, 1, -1, -1, -1]) sidebar.cycle(false, delta);
  assert.deepEqual(calls.map(([, id]) => id), ["w-d", "g-l", "worktree-only", "g-l", "w-d", "n-l"]);
});

test("main and worktree badges are separate, with neutral non-idle/total counts", () => {
  const rows = [checkout("s-l", null, "sysdef"), checkout("s-d", "desktop", "sysdef"), checkout("s-d2", "desktop", "sysdef"),
    checkout("w", "desktop", "sysdef", "fix")];
  const { sidebar } = harness(rows);
  const view = sidebar.snapshot(), [project] = view.projects;
  view.online.push("mac-mini");
  const sessions = rows => rows.flatMap(({ w }) => w.id === "w"
    ? [{ status: "working" }, { status: "done", subagent: true }]
    : w.id === "s-l" ? [{ status: "idle" }] : []);
  const draw = () => sidebar.row(project, view, sessions, colors, false);
  const row = draw();
  const badge = find(row, el => el?.attrs?.id?.[0]?.startsWith("project-agents-"));
  assert.equal(badge.nodes[0], "0/1");
  assert.deepEqual(badge.attrs.text_color, [colors.muted]);
  assert.deepEqual(badge.nodes[1].attrs.justify_center, []);
  assert.deepEqual(badge.nodes[1].nodes[0].attrs.size, [18]);
  const machine = label => find(row, el => el?.attrs?.tooltip?.[0]?.startsWith(label));
  assert.deepEqual(machine("Desktop").attrs.text_color, ["#ffffff"]);
  assert.deepEqual(machine("Mac mini").attrs.text_color, ["gray"]);
  assert.ok(find(machine("Mac mini"), el => el?.attrs?.source?.[0] === "mods/tty-spaces/mac-mini.svg"));
  assert.ok(find(machine("Mac mini"), el => el?.attrs?.source?.[0].endsWith("/plus.svg")));
  assert.ok(find(machine("Minibox One"), el => el === "╱"));
  assert.equal(find(row, el => el?.attrs?.pl?.[0] === 24)?.attrs.pl[0], 24);
  rows.at(-1).w.active = true;
  const worktree = sidebar.row(project.children[0], view, sessions, colors, false, "└─");
  const worktreeBadge = find(worktree, el => el?.attrs?.id?.[0]?.startsWith("project-agents-"));
  assert.equal(worktreeBadge.nodes[0], "2/2");
  assert.deepEqual(worktreeBadge.attrs.text_color, [colors.muted]);
  assert.ok(find(worktree, el => el?.attrs?.pl?.[0] === 44));
  assert.ok(find(worktree, el => el?.attrs?.source?.[0].endsWith("/branch.svg")));
  const selectedMachine = find(worktree, el => el?.attrs?.tooltip?.[0]?.startsWith("Desktop"));
  assert.deepEqual(selectedMachine.attrs.text_color, ["yellow"]);
  const outline = find(selectedMachine, el => el?.attrs?.border_color?.[0] === "outline");
  for (const side of ["left", "right", "top", "bottom"]) assert.deepEqual(outline.attrs[side], [0]);
  assert.deepEqual(find(selectedMachine, el => el?.attrs?.source?.[0].endsWith("/monitor.svg")).attrs.size, [17]);
  assert.equal(find(machine("Desktop"), el => el?.attrs?.border_color?.[0] === "outline"), undefined);
  machine("Desktop").attrs.on_click[0](null, { notify() {} });
  const expanded = draw();
  assert.ok(find(expanded, el => el?.attrs?.id?.[0] === "machine-space-s-d2" && el.nodes[0] === "2"));
});

test("agent colors distinguish no agents, working, done, idle, and blocked priority", () => {
  for (const [statuses, color] of [[[], "white"], [["working"], "yellow"], [["done"], "green"], [["idle"], "blue"],
    [["working", "done"], "purple"], [["working", "blocked"], "red"]]) {
    assert.equal(agentTone(statuses.map(status => ({ status })), colors, "white"), color);
  }
});

test("project totals include live pane-less child agents without double-counting kept ones", () => {
  const agents = [{ address: "desktop/t1", space: "desktop/s1", status: "working" },
    { address: "desktop/t2", space: "desktop/s1", status: "idle" }];
  const child = (address, parent, status, state = "live") => ({ address, parent, status, state });
  const sessions = liveSessions(agents, [
    child("desktop/t2", "desktop/t1", "idle"), child("desktop/t3", "desktop/t2", "blocked"),
    child("desktop/t4", "desktop/t1", "working", "exited"), child("desktop/t5", "desktop/t1", null),
    child("desktop/t6", "desktop/t1", "done"),
  ], [], []);
  assert.deepEqual(sessions, [agents[0], { ...agents[1], subagent: true },
    { address: "desktop/t3", space: "desktop/s1", status: "blocked", subagent: true },
    { address: "desktop/t6", space: "desktop/s1", status: "done", subagent: true }]);
  assert.equal(model.agentCount(sessions), "3/4");
  assert.equal(agentTone(sessions, colors, "white"), "yellow", "even kept or blocked children cannot color the workspace");
  assert.equal(agentTone(sessions.slice(1), colors, "white"), "white");
});

test("Repo and Changes omit footer hints without removing sync controls or error notes", async () => {
  const repo = await readFile(new URL("../mods/tty-repo/main.js", import.meta.url), "utf8");
  const changes = await readFile(new URL("../mods/tty-changes/main.js", import.meta.url), "utf8");
  assert.ok(!repo.includes("Read-only · browser opens locally"));
  assert.ok(!changes.includes("· Sync: j/k pick · h/l switch · Enter run"));
  assert.ok(changes.includes('["push", "pull", "diff"]'));
  assert.ok(changes.includes('id("commit-message")'));
  assert.ok(repo.includes("Boolean(this.note)"));
  assert.ok(changes.includes("Boolean(this.note)"));
});

test("each known machine has its own color, clear of the status colors", async () => {
  const { colors } = JSON.parse(await readFile(new URL("../themes/tokyonight-night.json", import.meta.url), "utf8"));
  const used = catalogue.map(m => m.color);
  assert.equal(model.machineColor("desktop", catalogue), "#7aa2f7");
  assert.equal(new Set(used).size, catalogue.length);
  for (const color of used) {
    assert.match(color, /^#[0-9a-f]{6}$/);
    assert.ok(![colors.working, colors.done, colors.blocked].includes(color));
  }
  assert.equal(model.machineColor("unknown", catalogue), null);
  assert.equal(model.canonicalName("Kotoko.local\n", catalogue), "desktop");
  assert.equal(model.canonicalName("new-box", catalogue), "new-box");
  assert.equal(model.canonicalName("", catalogue), "local");
});
