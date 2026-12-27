import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { VimEngine } from "../mods/tty-vim/engine.js";
import { Lines } from "../mods/tty-vim/lines.js";
import { search } from "../mods/tty-vim/motions.js";

const isWide = character => /\p{Script=Han}/u.test(character);

function screen(rows, width = 40) {
  const data = rows.map(row => {
    const { text, wrapped = false } = typeof row === "string" ? { text: row } : row;
    const cells = [...text].map(character => ({ text: character === " " ? "" : character, wide: isWide(character) }));
    let used = cells.reduce((sum, cell) => sum + (cell.wide ? 2 : 1), 0);
    for (; used < width; used++) cells.push({ text: "", wide: false });
    return { cells, wrapped };
  });
  return {
    data,
    read: (from, count) => {
      assert.ok(count <= 128);
      return { total: data.length, rows: data.slice(from, from + count) };
    },
  };
}

function vim(rows, cursor = { row: 0, col: 0 }, width) {
  const { read } = screen(rows, width);
  const lines = new Lines(read);
  const engine = new VimEngine(cursor);
  const press = keys => {
    let result;
    for (const key of keys) {
      result = engine.press(key, lines, 10);
      if (typeof result === "object") {
        let { query, direction, count } = result.search, found = engine.cursor;
        while (count-- && found) {
          const steps = search(lines, found, query, direction);
          let step;
          do step = steps.next(); while (!step.done);
          found = step.value;
        }
        if (found) engine.land(found);
        result.found = found;
      }
    }
    return result;
  };
  return { engine, lines, press, at: () => [engine.cursor.row, engine.cursor.col] };
}

test("motions follow Vim word, line and column rules", () => {
  const rows = ["  foo_bar(baz) qux", "", "x", "long line here"];
  for (const [keys, expected, from] of [
    ["w", [0, 2]], ["ww", [0, 9]], ["3w", [0, 10]], ["4w", [0, 13]],
    ["5w", [0, 15]], ["6w", [1, 0]], ["7w", [2, 0]], ["99w", [3, 13]],
    ["e", [0, 8]], ["ee", [0, 9]], ["5e", [0, 17]], ["6e", [2, 0]],
    ["b", [2, 0], { row: 3, col: 0 }], ["bb", [1, 0], { row: 3, col: 0 }], ["bbb", [0, 15], { row: 3, col: 0 }],
    ["$", [0, 17]], ["$0", [0, 0]], ["$^", [0, 2]], ["99l", [0, 17]], ["$99h", [0, 0]],
    ["G", [3, 0]], ["Ggg", [0, 2]], ["3G", [2, 0]], ["10l", [0, 10]],
    ["fb", [0, 6]], ["2fb", [0, 10]], ["tb", [0, 5]], ["fZ", [0, 0]],
    ["$jjj", [3, 13]], ["5l3j", [3, 5]], ["3j3k", [0, 0]],
  ]) {
    const { press, at } = vim(rows, from);
    press(keys);
    assert.deepEqual(at(), expected, keys);
  }
});

test("half pages use the visible height and accept counts", () => {
  const { press, at } = vim(Array.from({ length: 200 }, (_, i) => `row ${i}`));
  press(["ctrl-d"]);
  assert.deepEqual(at(), [5, 0]);
  press(["3", "ctrl-d"]);
  assert.deepEqual(at(), [20, 0]);
  press(["2", "ctrl-u"]);
  assert.deepEqual(at(), [10, 0]);
  press("G");
  assert.deepEqual(at(), [199, 0]);
});

test("G stops at the last text above a screen's blank rows", () => {
  const { press, at } = vim(["one", "$ ", "", ""]);
  press("G");
  assert.deepEqual(at(), [1, 0]);
});

test("soft-wrapped rows are one line for words, ends, characters and V", () => {
  const rows = ["before", { text: "abcde", wrapped: true }, { text: "fgh Z", wrapped: true }, "tail", "after"];
  const { engine, lines, press, at } = vim(rows, { row: 1, col: 1 }, 5);
  press("e");
  assert.deepEqual(at(), [2, 2]);
  press("$");
  assert.deepEqual(at(), [3, 3]);
  press("0fZ");
  assert.deepEqual(at(), [2, 4]);
  press("V");
  assert.deepEqual(engine.selection(lines), { at: { row: 1, col: 0 }, to: { row: 3, col: 0 }, mode: "line" });
  press("k");
  press("k");
  assert.deepEqual(engine.selection(lines), { at: { row: 3, col: 0 }, to: { row: 0, col: 0 }, mode: "line" });
});

test("wide characters are one step and keep terminal columns", () => {
  const { engine, lines, press, at } = vim(["日本 ok"]);
  press("l");
  assert.deepEqual(at(), [0, 2]);
  press("w");
  assert.deepEqual(at(), [0, 5]);
  engine.land({ row: 0, col: 3 });
  assert.deepEqual(engine.selection(lines).to, { row: 0, col: 2 });
});

test("search wraps, repeats in both directions and uses smart case", () => {
  const rows = ["Needle needle", "none", "a needle"];
  for (const [keys, expected] of [
    [[..."/needle", "enter"], [0, 7]],
    [[..."/needle", "enter", "n"], [2, 2]],
    [[..."/needle", "enter", "n", "n"], [0, 0]],
    [[..."/needle", "enter", "N"], [0, 0]],
    [[..."?needle", "enter"], [2, 2]],
    [[..."?needle", "enter", "n"], [0, 7]],
    [[..."2/needle", "enter"], [2, 2]],
    [[..."/Needle", "enter"], [0, 0]],
    [[..."/nex", "backspace", ..."edle", "enter"], [0, 7]],
    [[..."/needle", "enter", "/", "enter"], [2, 2]],
  ]) {
    const { press, at } = vim(rows);
    press(keys);
    assert.deepEqual(at(), expected, keys.join(""));
  }
  const missing = vim(rows);
  assert.equal(missing.press([..."/absent", "enter"]).found, null);
  assert.deepEqual(missing.at(), [0, 0]);
  const literal = vim(["a.c abc", "a+c"]);
  literal.press([..."/a+c", "enter"]);
  assert.deepEqual(literal.at(), [1, 0]);
});

test("search crosses read chunks in both directions", () => {
  const rows = Array.from({ length: 900 }, (_, i) => i === 3 || i === 700 ? "target" : "row");
  const { press, at } = vim(rows, { row: 300, col: 0 });
  press([..."/target", "enter"]);
  assert.deepEqual(at(), [700, 0]);
  press("N");
  assert.deepEqual(at(), [3, 0]);
});

test("v and V switch modes, and only a selection is copied", () => {
  const { engine, lines, press } = vim(["one two", "three"]);
  assert.equal(press("y"), "exit");
  assert.equal(press(["enter"]), "exit");
  press("wve");
  assert.deepEqual(engine.selection(lines), { at: { row: 0, col: 4 }, to: { row: 0, col: 6 }, mode: "cell" });
  assert.equal(press("y"), "copy");
  assert.equal(press(["enter"]), "copy");
  press("V");
  assert.equal(engine.selection(lines).mode, "line");
  press("v");
  assert.deepEqual(engine.selection(lines).at, { row: 0, col: 4 });
  press("v");
  assert.deepEqual(engine.selection(lines), { at: { row: 0, col: 6 }, to: { row: 0, col: 6 }, mode: "cell" });
  assert.equal(press("q"), "exit");
  assert.equal(press(["escape"]), "exit");
});

test("Escape and an empty Backspace leave only the search prompt", () => {
  const { engine, press } = vim(["one"]);
  assert.equal(press([..."/q", "escape"]), undefined);
  assert.equal(engine.prompt, null);
  press(["/", "backspace"]);
  assert.equal(engine.prompt, null);
  assert.equal(press(["escape"]), "exit");
});

async function mountView({ scroll = { total: 3, offset: 0, len: 3, from_bottom: 0 }, rows = ["one two", "three", "$ "] } = {}) {
  const state = { selection: null, place: { tab: "tab", pane: "pane", terminal: "t1" }, live: true, scroll, rows };
  const calls = [], timers = [];
  const api = {
    View: class {}, VimEngine, Lines, search, reportContext() {}, shared: () => null,
    props: () => ({ terminal: "t1", overlay: "vim" }), focused: () => state.place,
    panes: () => [{ terminal: "t1", scroll: state.scroll }],
    terminals: () => state.live ? [{ address: "t1", selection: state.selection }] : [],
    terminalRows: (_terminal, from, count) => screen(state.rows).read(from, count),
    nextCommand: () => new Promise(() => {}),
    closeOverlay: id => calls.push(["close", id]),
    run: (name, args) => calls.push([name, args]),
  };
  const source = await readFile(new URL("../mods/tty-vim/main.js", import.meta.url), "utf8");
  const { VimMode, keyName } = new Function(...Object.keys(api), source.replace(/^import .*;$/gm, "")
    .replace("export function", "function").replace("export default class", "class")
    + "\nreturn { VimMode, keyName };")(...Object.values(api));
  const view = new VimMode();
  const cx = {
    focus_handle: () => ({ focus() {}, is_focused: () => true }), notify() {}, spawn() {}, stop_propagation() {},
    timer: { after: (_ms, run) => timers.push(run) },
  };
  view.init({}, cx);
  const publish = () => {
    const last = calls.findLast(([name]) => name === "terminal.select")?.[1];
    if (last) state.selection = last.at === "cursor"
      ? { start: { row: 2, col: 2 }, end: { row: 2, col: 2 } }
      : { start: last.at, end: last.to ?? last.at };
  };
  const tick = () => { for (const run of timers.splice(0)) run(cx); };
  const type = keys => { for (const key of keys) view.keyDown({ key, key_char: key.length === 1 ? key : undefined, modifiers: {} }, cx); };
  return { view, state, calls, publish, tick, type, keyName, cx };
}

test("the view starts at the program cursor and keeps keys typed before it is known", async () => {
  const { calls, publish, tick, type } = await mountView();
  assert.deepEqual(calls, [["terminal.select", { terminal: "t1", at: "cursor" }]]);
  type("ggv$y");
  assert.equal(calls.length, 1);
  publish();
  tick();
  assert.deepEqual(calls.slice(-3), [
    ["terminal.select", { terminal: "t1", at: { row: 0, col: 0 }, to: { row: 0, col: 6 }, mode: "cell" }],
    ["close", "vim"], ["terminal.copy", undefined],
  ]);
});

test("a scrolled view starts on its last visible row and is not scrolled on exit", async () => {
  const { view, calls, publish } = await mountView({ scroll: { total: 100, offset: 40, len: 10, from_bottom: 50 } });
  assert.deepEqual(calls[0][1].at, { row: 49, col: 0 });
  publish();
  view.close();
  assert.deepEqual(calls.at(-1), ["terminal.clear_selection", { terminal: "t1" }]);
});

test("closing clears the highlight and returns to the prompt, but not in an ended terminal", async () => {
  const { view, state, calls } = await mountView();
  view.close();
  assert.deepEqual(calls.slice(-2), [
    ["terminal.clear_selection", { terminal: "t1" }],
    ["terminal.scroll", { terminal: "t1", to: "bottom" }],
  ]);
  state.live = false;
  const before = calls.length;
  view.close();
  assert.equal(calls.length, before);
});

test("the cursor follows text when history is pruned, but ignores its own pending moves", async () => {
  const { view, state, publish, tick, type } = await mountView({ rows: Array(50).fill("text") });
  publish();
  tick();
  type("ggjjjj");
  assert.equal(view.engine.cursor.row, 4);
  publish();
  type("j");
  assert.equal(view.engine.cursor.row, 5);
  state.selection = { start: { row: 2, col: 0 }, end: { row: 2, col: 0 } };
  type("l");
  assert.deepEqual(view.engine.cursor, { row: 2, col: 1 });
});

test("a long search runs in slices, holds later keys and can be cancelled", async () => {
  const rows = Array(5000).fill("row");
  rows[4000] = "target";
  const { view, publish, tick, type } = await mountView({ rows });
  publish();
  tick();
  type([..."gg/target", "enter", "v"]);
  assert.ok(view.searching);
  assert.equal(view.engine.mode, null);
  while (view.searching) tick();
  assert.equal(view.engine.cursor.row, 4000);
  assert.equal(view.engine.mode, "cell");
  type(["v", ..."gg/target", "enter", "escape"]);
  assert.equal(view.searching, null);
  assert.equal(view.engine.cursor.row, 0);
});

test("a search starts again when history is pruned under it", async () => {
  const rows = Array(5000).fill("row");
  rows[4000] = "target";
  const { view, state, publish, tick, type } = await mountView({ rows });
  publish();
  tick();
  type("100G");
  publish();
  type([..."/target", "enter"]);
  publish();
  tick();
  assert.ok(view.searching);
  state.rows = rows.slice(50);
  state.selection = { start: { row: 49, col: 0 }, end: { row: 49, col: 0 } };
  while (view.searching) { tick(); publish(); }
  assert.equal(view.engine.cursor.row, 3950);
});

test("keys use typed characters, and modified shortcuts are left alone", async () => {
  const { keyName } = await mountView();
  const name = (key, modifiers = {}, key_char) => keyName({ key, key_char, modifiers });
  assert.equal(name("g", { shift: true }, "G"), "G");
  assert.equal(name("g", { shift: true }), "G");
  assert.equal(name("4", { shift: true }, "$"), "$");
  assert.equal(name("space", {}, " "), " ");
  assert.equal(name("u", { control: true }), "ctrl-u");
  assert.equal(name("enter", {}, "\n"), "enter");
  assert.equal(name("[", { control: true, alt: true }, "{"), "{");
  assert.equal(name("x", { platform: true }, "x"), null);
  assert.equal(name("n", { alt: true }), null);
  assert.equal(name("f5"), null);
});

test("Escape and Ctrl+Space reach vim mode before Herdr's own bindings", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  assert.deepEqual(keys["mod:tty-vim"], { escape: "tty-vim.escape", "ctrl-space": "tty-vim.exit" });
});
