import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-tabs/browser.js", import.meta.url), "utf8");

function setup() {
  const opened = [];
  const openBrowser = new Function("run", `${source
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "")}; return openBrowser;`)((name, args) => opened.push([name, args]));
  return { openBrowser, opened };
}

test("each browser tab is a pane with its own id", () => {
  const { openBrowser, opened } = setup();
  openBrowser();
  openBrowser();
  assert.deepEqual(opened.map(([command, { mod, name }]) => [command, mod, name]), [
    ["tab.new", "browser-pane", "browser"], ["tab.new", "browser-pane", "browser"],
  ]);
  const ids = opened.map(([, { props }]) => props.id);
  assert.ok(ids.every(Boolean));
  assert.notEqual(ids[0], ids[1]);
});

test("a browser split opens to the right", () => {
  const { openBrowser, opened } = setup();
  openBrowser({ split: true });
  const [[command, { direction, mod, props }]] = opened;
  assert.deepEqual([command, direction, mod], ["pane.split", "right", "browser-pane"]);
  assert.ok(props.id);
});
