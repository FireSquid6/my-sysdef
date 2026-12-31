import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = name => readFile(new URL(`../mods/${name}/main.js`, import.meta.url), "utf8");
const paneCommands = await source("tty-pane-commands");
const load = (code, api) => new Function(...Object.keys(api), code
  .replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(api));

function popup(current = null, { quickWindow, failSplit, splitTarget } = {}) {
  const calls = [];
  const jobs = [];
  const api = {
    View: class {}, focused: () => current, props: () => ({ overlay: "prefix", ...splitTarget }),
    panes: () => [{ pane: "clicked", tab: "clicked-tab" }],
    spaces: () => [{ id: "elsewhere", machine: "wrong", tabs: [] }, { id: "s", machine: "remote", tabs: [{ id: "clicked-tab" }] }],
    closeOverlay: id => calls.push(["dismiss", id]), run: (...args) => calls.push(args),
    exec: async (program, [verb, command, args]) => {
      assert.equal(program, "herdr-app");
      assert.equal(verb, "do");
      calls.push([command, JSON.parse(args)]);
      if (failSplit && command === "pane.split") return { code: 1, stderr: "failed" };
      return { code: 0, stdout: '{"pane":"new"}' };
    },
    shared: key => key === "quick.window" ? quickWindow : null,
    openOverlay: spec => calls.push(["open", spec.mod, spec.kind, spec.props]), notify: note => calls.push(["notify", note.level]),
  };
  const PaneCommands = load(paneCommands, api);
  const view = new PaneCommands();
  view.init(null, { focus_handle: () => ({ focus() {} }) });
  return {
    calls,
    press: (key, modifiers = {}) => view.keyDown({ key, modifiers }, {
      stop_propagation() {}, notify() {}, spawn: job => jobs.push(job()),
    }),
    settle: () => Promise.all(jobs),
  };
}

test("TTY uses the Ctrl+Space dialog instead of the direct pane and tab shortcuts", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url)));
  const tty = keys["layout:tty"];
  assert.equal(tty["ctrl-space"], "mod.open:tty-pane-commands");
  for (const suffix of ["o", "e", "t", "w", "x"]) {
    assert.equal(tty[`ctrl-shift-${suffix}`], "terminal");
  }
});

const current = { space: "s", tab: "current", pane: "target" };
const dismiss = ["dismiss", "prefix"];

test("each direction waits for a pane type; left and up swap the returned pane", async () => {
  for (const [key, direction, reverse] of [["r", "right"], ["l", "right", true], ["u", "down", true], ["d", "down"]]) {
    for (const [type, mod] of [["b", "browser-pane"], ["t", undefined], ["s", "screen-pane"]]) {
      const { press, calls, settle } = popup(current);
      press(key);
      assert.deepEqual(calls, []);
      press(type);
      await settle();
      const split = calls[reverse ? 0 : 1];
      assert.equal(split[0], "pane.split");
      const { props, ...args } = split[1];
      assert.deepEqual(args, { pane: "target", direction, ...(mod ? { mod } : {}) });
      if (type === "b") assert.ok(props.id);
      if (type === "s") assert.deepEqual(props, { machine: "remote" });
      if (type === "t") assert.equal(props, undefined);
      assert.deepEqual(calls, reverse ? [split, ["pane.swap", { pane: "new", target: "target" }], dismiss] : [dismiss, split]);
    }
  }
});

test("right-click splits open the shared chooser for the clicked pane, not the focused one", async () => {
  const calls = [];
  const Menu = load(await source("tty-menu"), {
    View: class {}, props: () => ({ overlay: "context", tab: "pane", target: { pane: "clicked" } }),
    panes: () => [{ pane: "clicked" }], terminals: () => [],
    closeOverlay: id => calls.push(["dismiss", id]), openOverlay: spec => calls.push(spec),
  });
  for (const [row, direction] of [[0, "right"], [1, "down"]]) {
    new Menu().choose(row);
    assert.deepEqual(calls.shift(), ["dismiss", "context"]);
    const chooser = calls.shift();
    assert.equal(chooser.mod, "tty-pane-commands");
    assert.deepEqual(chooser.props, { pane: "clicked", direction });
    const { press, calls: splitCalls } = popup(current, { splitTarget: chooser.props });
    press("s");
    assert.deepEqual(splitCalls, [dismiss, ["pane.split", { pane: "clicked", direction, mod: "screen-pane", props: { machine: "remote" } }]]);
  }
});

test("the new-item menu opens browser and screen tabs through the tab bar", async () => {
  const element = new Proxy({}, { get: () => () => element });
  const calls = [];
  const NewMenu = load(await source("tty-new-menu"), {
    View: class {}, theme: () => ({}), spaces: () => [{ active: true }],
    v_flex: () => element, div: () => element, svg: () => element,
    run: command => calls.push(command),
  });
  const menu = new NewMenu();
  menu.agents = [];
  const rows = new Map();
  menu.row = (id, _icon, _name, action, _hint, enabled) => { rows.set(id, { action, enabled }); return element; };
  menu.render();
  for (const name of ["browser", "screen"]) {
    assert.equal(rows.get(name).enabled, true);
    rows.get(name).action();
  }
  assert.deepEqual(calls, ["tty-tabs.browser-tab", "tty-tabs.screen-tab"]);
});

test("New tab waits for a type and uses the tab bar's actions", () => {
  for (const [type, command] of [
    ["t", "tty-tabs.new-terminal"],
    ["b", "tty-tabs.browser-tab"],
    ["s", "tty-tabs.screen-tab"],
  ]) {
    const { press, calls } = popup(current);
    press("t");
    assert.deepEqual(calls, []);
    press(type);
    assert.deepEqual(calls, [dismiss, [command]]);
  }
});

test("a failed reverse split reports the error and never swaps", async () => {
  const { press, calls, settle } = popup(current, { failSplit: true });
  press("l");
  press("t");
  await settle();
  assert.deepEqual(calls, [["pane.split", { pane: "target", direction: "right" }], ["notify", "error"], dismiss]);
});

test("Backspace goes back; Escape dismisses either menu", () => {
  for (const key of ["r", "t"]) {
    const { press, calls } = popup(current);
    press(key);
    press("backspace");
    press("b");
    assert.deepEqual(calls, []);
    press(key);
    press("escape");
    assert.deepEqual(calls, [dismiss]);
  }
  const root = popup(current);
  root.press("escape");
  assert.deepEqual(root.calls, [dismiss]);
});

test("pane, tab, and workspace close are separate and use native confirmation", () => {
  for (const [key, action] of [
    ["x", ["pane.close", { pane: "target" }]],
    ["w", ["tab.close", { id: "current" }]],
    ["q", ["space.close", { id: "s" }]],
  ]) {
    const { press, calls } = popup(current);
    press(key);
    assert.deepEqual(calls, [dismiss, action]);
  }
  const { press, calls } = popup({ ...current, pane: null });
  press("x");
  assert.deepEqual(calls, [dismiss]);
});

test("[ opens vim mode on the terminal shown in the focused pane", () => {
  for (const [current, expected] of [
    [{ terminal: "t1", shown: null }, [["open", "tty-vim", "popup", { terminal: "t1" }]]],
    [{ terminal: "t1", shown: "t2" }, [["open", "tty-vim", "popup", { terminal: "t2" }]]],
    [{ terminal: null, shown: null }, []],
  ]) {
    const { press, calls } = popup(current);
    press("[");
    assert.deepEqual(calls, [["dismiss", "prefix"], ...expected]);
  }
  const quick = popup({ terminal: "t1" }, { quickWindow: { terminal: "quick" } });
  quick.press("[");
  assert.deepEqual(quick.calls, [["dismiss", "prefix"], ["notify", "warning"]]);
});

test("unknown and modified keys do not activate actions", () => {
  const { press, calls } = popup();
  press("enter");
  press("b");
  press("x", { control: true });
  press("q", { shift: true });
  assert.deepEqual(calls, []);
});
