import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as model from "../mods/tty-home/model.js";

const { homeGrid, moveSelection, selectionFor, machineChoices, cellStatus, openInCell } = model;
const space = (id, machine) => ({ id, name: id, machine });
const main = space("main", null), remote = space("remote", "desktop"), worktree = space("fix", "desktop");
const layouts = [{ name: null, layout: "ready" }, { name: "desktop", layout: "ready" }, { name: "mac-mini", layout: "unavailable" }];
const project = { key: "repo", name: "Project", directory: "project" };
const catalogue = JSON.parse(await readFile(new URL("../machines.json", import.meta.url), "utf8"));
const snapshot = { machines: catalogue, order: [null, "desktop", "mac-mini"], localName: "deisslaptop", index: {
  main: project, remote: project, fix: { ...project, worktreeKey: "repo:fix", worktreeName: "fix/sync", branch: "fix/sync" },
} };

const source = await readFile(new URL("../mods/tty-home/main.js", import.meta.url), "utf8");
function harness(all = [main, remote, worktree]) {
  const overlays = [], calls = [], closed = [];
  const api = { View: class {}, ...model, machines: () => layouts, spaces: () => all, shared: () => snapshot,
    layout: () => ({ children: [{ content: { mod: "tty-spaces" } }] }), props: () => ({ overlay: "home" }),
    openOverlay: spec => overlays.push(spec), closeOverlay: id => closed.push(id), run: (...args) => calls.push(args),
  };
  const Home = new Function(...Object.keys(api), source.replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(api));
  const view = new Home();
  const press = key => view.press({ key }, { stop_propagation() {}, notify() {} });
  return { view, press, overlays, calls, closed };
}

test("Home uses the sidebar identity and gives linked worktrees their own rows even without a main space", () => {
  const grid = homeGrid([main, remote, worktree], layouts, snapshot);
  assert.deepEqual(grid.columns, [null, "desktop", "mac-mini"]);
  assert.deepEqual(grid.lines.map(({ row, spaces }) => [row.label, row.worktree, spaces.map(s => s?.id)]), [
    ["Project", false, ["main", "remote", undefined]], ["fix/sync", true, [undefined, "fix", undefined]],
  ]);
  const { lines } = homeGrid([worktree], layouts, snapshot);
  assert.equal(lines[0].row.label, "Project");
  assert.ok(lines[0].spaces.every(s => !s));
  assert.equal(lines[1].spaces[1].id, "fix");
});

test("Home waits for the coherent sidebar index rather than showing extra checkout rows", () => {
  const { view } = harness();
  assert.equal(view.grid({}), null);
  assert.equal(view.grid({ ...snapshot, loading: true }), null);
  const ready = view.grid(snapshot);
  assert.equal(ready.lines.length, 2);
  assert.equal(view.grid({ ...snapshot, loading: true }), ready);
});

test("navigation lands on empty cells and Enter prefills the selected machine without another chooser", () => {
  const { view, press, overlays, closed } = harness();
  view.active = "main";
  const grid = view.grid(snapshot);
  const selected = selectionFor(grid, undefined, "main");
  assert.deepEqual(moveSelection(grid, selected, "down"), { row: "repo:fix", i: 0, machine: null });
  press("j");
  press("enter");
  assert.deepEqual(closed, ["home"]);
  assert.deepEqual(overlays[0].props, { browseMachine: "", root: "worktrees", shellOnly: true, prefill: "~/worktrees/project/fix/sync" });
  assert.deepEqual(openInCell(grid.lines[0].row, "desktop"), { browseMachine: "desktop", root: "source", shellOnly: true, prefill: "~/source/project" });
});

test("occupied cells select their space; an offline cell can be focused but not opened", () => {
  const { view, press, overlays, calls } = harness();
  view.active = "main";
  press("l"); press("enter");
  assert.deepEqual(calls, [["space.select", { id: "remote" }]]);
  press("l"); press("enter");
  assert.equal(view.selected.machine, "mac-mini");
  assert.equal(overlays.length, 0);
  assert.equal(calls.length, 1);
});

test("fixed machine slots keep their numbers and W/S/H select a directory root", () => {
  assert.deepEqual(machineChoices("desktop", layouts, catalogue).map(m => [m.machine, m.ready]), [
    ["deisslaptop", false], [null, true], ["mac-mini", false], ["minibox-one", false],
  ]);
  const { view, press, overlays } = harness();
  view.machinePicker = true;
  view.root = "source";
  press("w"); press("3");
  assert.equal(overlays.length, 0);
  press("2"); press("h"); press("1"); press("s"); press("2");
  assert.deepEqual(overlays.map(o => o.props), [
    { browseMachine: "desktop", root: "worktrees", shellOnly: true },
    { browseMachine: "", root: "home", shellOnly: true },
    { browseMachine: "desktop", root: "source", shellOnly: true },
  ]);
});

test("Home renders the sidebar's foreground-only colors and working / needs-attention markers", () => {
  assert.deepEqual(cellStatus([{ status: "working" }, { status: "blocked", subagent: true }]), { tone: "ansi3", mark: "working" });
  assert.deepEqual(cellStatus([{ status: "blocked" }]), { tone: "ansi1", mark: "blocked" });
  assert.deepEqual(cellStatus([{ status: "done" }]), { tone: "ansi2", mark: "done" });
  assert.deepEqual(cellStatus([{ status: "idle" }]), { tone: "ansi4", mark: "idle" });
  assert.deepEqual(cellStatus([{ status: "working" }, { status: "idle" }]), { tone: "ansi5", mark: "working" });
});

test("TTY navigation uses Vim directions without taking Ctrl+W from the terminal", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  const tty = keys["layout:tty"];
  assert.equal(tty["ctrl-o"], tty["alt-o"]);
  assert.equal(tty["alt-h"], "tty-spaces.machine-prev");
  assert.equal(tty["alt-j"], "tty-spaces.project-next");
  assert.equal(tty["alt-k"], "tty-spaces.project-prev");
  assert.equal(tty["alt-l"], "tty-spaces.machine-next");
  assert.equal(tty["ctrl-alt-j"], "agent.next");
  assert.equal(tty["ctrl-alt-k"], "agent.prev");
  assert.equal(keys.global["alt-down"], "pane.go:down");
  assert.equal(tty["ctrl-w"] ?? keys.global["ctrl-w"], undefined);
});
