import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const json = async path => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
test("TTY uses popup bindings instead of sidebar panels", async () => {
  const keys = await json("../keys.json"), layout = await json("../layouts/tty.json");
  const oldIds = ["panel", "panel-body", "files", "changes", "repo"];
  const hasPanel = node => oldIds.includes(node.id) || (node.children ?? []).some(hasPanel);
  assert.equal(hasPanel(layout), false);
  assert.equal(keys["layout:tty"]["alt-f"], "tty-tabs.yazi");
  assert.equal(keys["layout:tty"]["alt-c"], "tty-tabs.lazygit");
  assert.equal(keys["layout:tty"]["alt-r"], "tty-tabs.gh-dash");
  assert.equal(keys["mod:tty-repo"]["ctrl-tab"], "tty-repo.cycle");
  assert.equal(keys["mod:tty-changes"]["ctrl-tab"], "tty-changes.cycle");
  for (const section of ["mod:tty-repo", "mod:tty-changes"]) assert.equal(keys[section]["shift-tab"], undefined);
});
