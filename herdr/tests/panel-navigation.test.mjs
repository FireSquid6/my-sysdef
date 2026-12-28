import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { nextTerminalName } from "../mods/tty-tabs/titles.js";

// Exercise the real navigation methods without GPUI or live user terminals.
async function load(name, dependencies = {}) {
  const source = await readFile(new URL(`../mods/${name}/main.js`, import.meta.url), "utf8");
  return new Function("View", ...Object.keys(dependencies), source.replace(/^import .*;$/gm, "").replace("export default class", "return class"))(class {}, ...Object.values(dependencies));
}
const Files = await load("tty-files"), Changes = await load("tty-changes");
const event = (key, modifiers = {}) => ({ key, modifiers });
const cx = { stop_propagation() {}, notify() {} };
function files() {
  const view = new Files();
  Object.assign(view, { visible: [{ path: "src", dir: true }, { path: "src/a.js", dir: false }, { path: "b.js", dir: false }],
    selected: "src", folders: new Set(["src"]), scroll: { scroll_to_item() {} }, handle: { focus() {} },
    toggle(path) { this.folders.has(path) ? this.folders.delete(path) : this.folders.add(path); },
    show(path) { this.file = path; } });
  return view;
}
test("files move, open preview, and return to tree", () => {
  const view = files();
  view.navigate(event("j"), cx); assert.equal(view.selected, "src/a.js");
  view.navigate(event("enter"), cx); assert.equal(view.file, "src/a.js");
  view.navigate(event("h"), cx); assert.equal(view.file, null);
  view.navigate(event("G"), cx); assert.equal(view.selected, "b.js");
  view.navigate(event("g"), cx); assert.equal(view.selected, "src");
});
test("files left collapses parent; right expands directory", () => {
  const view = files(); view.selected = "src/a.js";
  view.navigate(event("h"), cx); assert.equal(view.selected, "src"); assert.equal(view.folders.has("src"), false);
  view.navigate(event("l"), cx); assert.equal(view.folders.has("src"), true);
});
test("Alt shortcuts are not swallowed by panel navigation", () => {
  const view = files(); view.navigate(event("j", { alt: true }), cx);
  assert.equal(view.selected, "src");
});
test("right stays on an expanded empty directory", () => {
  const view = files();
  view.visible = [{ path: "src", dir: true }, { path: "sibling", dir: false }];
  view.navigate(event("l"), cx); assert.equal(view.selected, "src");
});
test("changes select, preview, scroll diff, and enter commit input", () => {
  const view = new Changes();
  Object.assign(view, { files: [{ path: "a" }, { path: "b" }], rows: [{}, {}, {}], selected: "a", diffAt: 0,
    scroll: { scroll_to_item() {} }, diffScroll: { scroll_to_item() {} }, input: { focus() {} },
    pick(path) { this.open = path; } });
  view.navigate(event("j"), cx); assert.equal(view.selected, "b");
  view.navigate(event("l"), cx); assert.equal(view.open, "b"); assert.equal(view.inDiff, true);
  view.navigate(event("G"), cx); assert.equal(view.diffAt, 2);
  view.navigate(event("h"), cx); assert.equal(view.inDiff, false);
  view.navigate(event("i"), cx); assert.equal(view.typing, true);
});
test("Changes Ctrl+Tab reaches every control; vim keys reverse and Shift+Tab is ignored", () => {
  const view = new Changes();
  Object.assign(view, { handle: { focus() {} }, input: { focus() {} } });
  const seen = [];
  for (let i = 0; i < 7; i++) { view.navigate(event("tab", { control: true }), cx); seen.push(view.focusArea); }
  assert.deepEqual(seen, ["preview", "message", "commit", "push", "pull", "diff", "files"]);
  view.navigate(event("tab", { shift: true }), cx); assert.equal(view.focusArea, "files");
  view.focusArea = "push"; view.navigate(event("h"), cx); assert.equal(view.focusArea, "commit");
  view.focusArea = "diff"; view.remoteDiff = true;
  view.navigate(event("tab", { control: true }), cx); assert.equal(view.focusArea, "close-diff");
});
test("Changes keyboard activates buttons and Escape closes upstream preview", () => {
  const view = new Changes(), calls = [];
  Object.assign(view, { sync: action => calls.push(action), commit: () => calls.push("commit"),
    handle: { focus() {} }, rows: [], diffAt: 0, refresh() {} });
  for (const action of ["push", "pull", "diff", "commit"]) {
    view.focusArea = action; view.navigate(event("enter"), cx);
  }
  assert.deepEqual(calls, ["push", "pull", "diff", "commit"]);
  view.focusArea = "push"; view.navigate(event("space"), cx); assert.equal(calls.at(-1), "push");
  view.remoteDiff = true; view.navigate(event("escape"), cx);
  assert.equal(view.remoteDiff, false); assert.equal(view.focusArea, "files");
});
test("tool shortcuts open popups and terminal return keeps its cross-tab fallback", async () => {
  const calls = [], tools = [], browsers = [],
    commands = ["yazi", "lazygit", "gh-dash", "browser-tab", "browser-right", "browser-window", "browser-take-over", "terminal"];
  const Tabs = await load("tty-tabs", {
    QuickTerminal: class { hide() {} }, WorktreePopup: class {},
    ToolPopup: class { open(program) { tools.push(program); } },
    BrowserWindows: class {
      open(_cx, options = {}) { browsers.push(options); }
      takeOver() { browsers.push("take over"); }
    },
    ScrollHandle: { new() { return {}; } },
    nextCommand: () => commands.length ? Promise.resolve(commands.shift()) : new Promise(() => {}),
    run: (command, args) => calls.push([command, args]),
    focused: () => ({ tab: "mod-only" }), panes: () => [{ tab: "terminal-tab", terminal: "t1" }],
  });
  new Tabs().init({}, { spawn(task) { task(cx); }, ...cx });
  for (let i = 0; i < 9; i++) await Promise.resolve();
  assert.deepEqual(tools, ["yazi", "lazygit", "gh-dash"]);
  assert.deepEqual(browsers, [{}, { split: true }, { window: true }, "take over"]);
  assert.deepEqual(calls, [["tab.select", { id: "terminal-tab" }], ["pane.focus", { terminal: "t1" }]]);
});
test("a screen tab opens the picker for the active workspace's machine", async () => {
  const calls = [];
  let active = null;
  const Tabs = await load("tty-tabs", {
    spaces: () => [{ machine: "wrong", active: false }, { machine: active, active: true }],
    run: (command, args) => calls.push([command, args]),
  });
  const tabs = new Tabs();
  tabs.openScreen();
  active = "box";
  tabs.openScreen();
  assert.deepEqual(calls, [
    ["tab.new", { mod: "screen-pane" }],
    ["tab.new", { mod: "screen-pane", props: { machine: "box" } }],
  ]);
});
test("child peek uses the TTY header and closes without a terminal command", async () => {
  const overlays = [], closed = [], calls = [];
  const Tabs = await load("tty-tabs", {
    openOverlay: spec => { overlays.push(spec); return "child-peek"; },
    closeOverlay: id => closed.push(id),
    run: (command, args) => calls.push([command, args]),
  });
  const tabs = new Tabs();
  tabs.peekChild("remote/t2");
  assert.deepEqual(overlays[0].layout.children.map(block => block.content), [
    { mod: "tty-peek", props: { terminal: "remote/t2" } }, { terminal: "remote/t2" },
  ]);
  tabs.closeChildPeek();
  assert.deepEqual(closed, ["child-peek"]);
  assert.ok(calls.every(([command]) => command === "overlay.close"));
});

test("new terminal tabs use the first free term number in the target space", async () => {
  const calls = [];
  const Tabs = await load("tty-tabs", {
    nextTerminalName,
    shared: () => ({ s1: { t2: { shell: "term2" } } }),
    spaces: () => [{ id: "s1", active: true, tabs: [{ name: "term1", named: true }, { id: "t2" }, { name: "term4", named: true }] },
      { id: "desktop/s2", tabs: [{ name: "term1", named: true }, { name: "term2", named: true }, { name: "browser", named: true }] }],
    run: (...args) => calls.push(args),
  });
  const tabs = new Tabs();
  tabs.newTerminal(); tabs.newTerminal("desktop/s2"); tabs.newTerminal("missing");
  assert.deepEqual(calls, [["tab.new", { name: "term3", space: "s1" }], ["tab.new", { name: "term3", space: "desktop/s2" }]]);
});

test("header uses the parent project and branch, not the worktree's path or display name", async () => {
  const Tabs = await load("tty-tabs");
  const tabs = new Tabs();
  const projects = { localName: "deisslaptop", index: { work: { name: "Sysdef", branch: "fix/sync" } } };
  assert.equal(tabs.location({ id: "work", name: "fix-sync", machine: "desktop" }, projects), "desktop/Sysdef:fix/sync");
  assert.equal(tabs.location({ id: "plain", name: "Notes" }, projects), "deisslaptop/Notes");
  assert.equal(tabs.location(null, projects), "");
});

test("numeric prefixes move Files by 10j and 4k and then reset", () => {
  const view = files();
  view.visible = Array.from({ length: 30 }, (_, i) => ({ path: `file-${i}`, dir: false }));
  view.selected = "file-0";
  for (const key of "10j4k") view.navigate(event(key), cx);
  assert.equal(view.selected, "file-6");
  view.navigate(event("j"), cx); assert.equal(view.selected, "file-7");
});
test("numeric prefixes move Changes list and diff, clamped to bounds", () => {
  const view = new Changes();
  Object.assign(view, { files: Array.from({ length: 30 }, (_, i) => ({ path: String(i) })),
    rows: Array.from({ length: 40 }, () => ({})), selected: "0", diffAt: 0,
    scroll: { scroll_to_item() {} }, diffScroll: { scroll_to_item() {} } });
  for (const key of "10j4k") view.navigate(event(key), cx);
  assert.equal(view.selected, "6");
  view.inDiff = true;
  for (const key of "10j4k") view.navigate(event(key), cx);
  assert.equal(view.diffAt, 6);
  for (const key of "99j") view.navigate(event(key), cx);
  assert.equal(view.diffAt, 39);
});
test("slash enters search and Escape returns to tree", () => {
  const view = files();
  let focused = false;
  view.searchInput = { focus() { focused = true; } };
  view.navigate(event("/"), cx);
  assert.equal(view.searching, true); assert.equal(focused, true);
  view.searchTyping = true;
  view.navigate(event("escape"), cx);
  assert.equal(view.searching, false); assert.equal(view.searchTyping, false);
});
test("fuzzy search ignores case and allows gaps but preserves character order", () => {
  const view = files(); view.query = "mJS";
  assert.equal(view.matches("main.javascript"), true);
  assert.equal(view.matches("MAIN.JS"), true);
  assert.equal(view.matches("json.simple"), false);
  view.query = "aa"; assert.equal(view.matches("a.js"), false);
  view.query = ""; assert.equal(view.matches("anything"), true);
});
test("search only filters listed entries, including directories and expanded children", async () => {
  const element = new Proxy({}, { get() { return () => element; } });
  const SearchFiles = await load("tty-files", {
    h_flex: () => element, div: () => element, svg: () => element,
  });
  const view = new SearchFiles();
  Object.assign(view, { searching: true, query: "mJS", marks: {}, root: "/project", visible: [],
    folders: new Set(["open"]), entries: new Map([
      ["", [{ name: "closed", dir: true }, { name: "open", dir: true }, { name: "myJS", dir: true }]],
      ["closed", [{ name: "main.js", dir: false }]],
      ["open", [{ name: "main.js", dir: false }, { name: "unrelated", dir: false }]],
    ]) });
  view.rows("", 0, [], {});
  assert.deepEqual(view.visible, [{ path: "open/main.js", dir: false }, { path: "myJS", dir: true }]);
  view.visible = []; view.searching = false; view.rows("", 0, [], {});
  assert.equal(view.visible.length, 5);
});
