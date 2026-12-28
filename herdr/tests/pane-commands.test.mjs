import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-pane-commands/main.js", import.meta.url), "utf8");

function popup(allPanes = [], current = null, quickWindow = null) {
  const calls = [];
  const api = {
    View: class {}, panes: () => allPanes, focused: () => current, props: () => ({ overlay: "prefix" }),
    closeOverlay: id => calls.push(["dismiss", id]), run: (...args) => calls.push(args),
    shared: key => key === "quick.window" ? quickWindow : null,
    openOverlay: spec => calls.push(["open", spec.mod, spec.kind, spec.props]), notify: note => calls.push(["notify", note.level]),
  };
  const PaneCommands = new Function(...Object.keys(api), source
    .replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(api));
  const view = new PaneCommands();
  return {
    calls,
    press: (key, modifiers = {}) => view.keyDown({ key, modifiers }, { stop_propagation() {} }),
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

test("menu dismisses before dispatch and delegates workspace confirmation to Herdr", () => {
  for (const [key, expected] of [
    ["escape", []],
    ["v", [["pane.split", { direction: "right" }]]],
    ["s", [["pane.split", { direction: "down" }]]],
    ["t", [["tty-tabs.new-terminal", {}]]],
    ["b", [["tty-tabs.browser-tab", {}]]],
    ["r", [["tty-tabs.browser-right", {}]]],
    ["w", [["tty-tabs.browser-window", {}]]],
    ["d", [["tty-tabs.screen-tab", {}]]],
    ["q", [["space.close", {}]]],
  ]) {
    const { press, calls } = popup();
    press(key);
    assert.deepEqual(calls, [["dismiss", "prefix"], ...expected], key);
  }
});

test("x closes only the focused pane, or its tab if it is the last pane", () => {
  const current = { space: "s", tab: "current", pane: "target" };
  const target = { pane: "target", tab: "current", focused: true };
  const otherTab = { pane: "other", tab: "different", focused: true };
  const split = popup([otherTab, target, { pane: "split", tab: "current" }], current);
  split.press("x");
  assert.deepEqual(split.calls, [["dismiss", "prefix"], ["pane.close", { pane: "target" }]]);

  const single = popup([otherTab, target, { pane: "split", tab: "different" }], current);
  single.press("x");
  assert.deepEqual(single.calls, [["dismiss", "prefix"], ["tab.close", { id: "current", confirmed: true }]]);
});

test("x ignores other tabs' focused panes and does nothing without a focused model pane", () => {
  const lone = { pane: "lone", tab: "background", focused: true };
  const block = popup([lone], { space: "s", tab: "current", pane: null, terminal: "t1" });
  block.press("x");
  assert.deepEqual(block.calls, [["dismiss", "prefix"]]);
  const none = popup([lone], null);
  none.press("x");
  assert.deepEqual(none.calls, [["dismiss", "prefix"]]);
});

test("[ opens vim mode on the terminal shown in the focused pane", () => {
  for (const [current, expected] of [
    [{ terminal: "t1", shown: null }, [["open", "tty-vim", "popup", { terminal: "t1" }]]],
    [{ terminal: "t1", shown: "t2" }, [["open", "tty-vim", "popup", { terminal: "t2" }]]],
    [{ terminal: null, shown: null }, []],
  ]) {
    const { press, calls } = popup([], current);
    press("[");
    assert.deepEqual(calls, [["dismiss", "prefix"], ...expected]);
  }
  const quick = popup([], { terminal: "t1" }, { terminal: "quick" });
  quick.press("[");
  assert.deepEqual(quick.calls, [["dismiss", "prefix"], ["notify", "warning"]]);
});

test("unknown and modified keys do not activate actions", () => {
  const { press, calls } = popup();
  press("enter");
  press("x", { control: true });
  press("q", { shift: true });
  assert.deepEqual(calls, []);
});
