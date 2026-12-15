import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-pane-commands/main.js", import.meta.url), "utf8");

function popup(tabPanes = []) {
  const calls = [];
  const api = {
    View: class {}, panes: () => tabPanes, props: () => ({ overlay: "prefix" }),
    closeOverlay: id => calls.push(["dismiss", id]), run: (...args) => calls.push(args),
  };
  const PaneCommands = new Function(...Object.keys(api), source
    .replace(/^import .*;$/gm, "").replace("export default class", "return class"))(...Object.values(api));
  const view = new PaneCommands();
  return {
    calls,
    press: (key, modifiers = {}) => view.keyDown({ key, modifiers }, { stop_propagation() {} }),
  };
}

test("TTY uses the Ctrl+Shift+Space dialog instead of the direct pane and tab shortcuts", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url)));
  const tty = keys["layout:tty"];
  assert.equal(tty["ctrl-shift-space"], "mod.open:tty-pane-commands");
  for (const suffix of ["o", "e", "t", "w", "x"]) {
    assert.equal(tty[`ctrl-shift-${suffix}`], "terminal");
  }
});

test("menu dismisses before dispatch and delegates workspace confirmation to Herdr", () => {
  for (const [key, expected] of [
    ["escape", []],
    ["v", [["pane.split", { direction: "right" }]]],
    ["s", [["pane.split", { direction: "down" }]]],
    ["t", [["tab.new", {}]]],
    ["b", [["browser.new", { place: "tab" }]]],
    ["k", [["browser.new", { place: "right" }]]],
    ["d", [["browser.new", { place: "down" }]]],
    ["q", [["space.close", {}]]],
  ]) {
    const { press, calls } = popup();
    press(key);
    assert.deepEqual(calls, [["dismiss", "prefix"], ...expected], key);
  }
});

test("x closes only the focused pane, or its tab if it is the last pane", () => {
  const focused = { pane: "target", tab: "current", focused: true };
  const otherTab = { pane: "other", tab: "different" };
  const split = popup([focused, otherTab, { pane: "split", tab: "current" }]);
  split.press("x");
  assert.deepEqual(split.calls, [["dismiss", "prefix"], ["pane.close", { pane: "target" }]]);

  const single = popup([focused, otherTab]);
  single.press("x");
  assert.deepEqual(single.calls, [["dismiss", "prefix"], ["tab.close", { id: "current", confirmed: true }]]);
});

test("unknown and modified keys do not activate actions", () => {
  const { press, calls } = popup();
  press("enter");
  press("x", { control: true });
  press("q", { shift: true });
  assert.deepEqual(calls, []);
});
