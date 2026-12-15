import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { searchRows } from "../mods/tty-workspace-search/model.js";

const spaces = [
  { id: "laptop/s1", machine: "laptop", name: "sysdef", tabs: [{ id: "laptop/t1", name: "foo" }] },
  { id: "desk-test/s1", machine: "desk-test", name: "tools-sysdef", tabs: [] },
  { id: "s1", machine: null, name: "sysdef", tabs: [{ id: "t1", name: "food" }, { id: "t2", name: "foo" }] },
  { id: "dev-host/s1", machine: "dev-host", name: "sysdef", tabs: [{ id: "dev-host/t1", name: "foo" }] },
];
const rows = query => searchRows(spaces, "desktop", query);
const labels = query => rows(query).map(row => row.label);

test("workspace search labels duplicates by machine and ranks fuzzy segments", () => {
  assert.deepEqual(labels(""), [
    "laptop/sysdef", "desk-test/tools-sysdef", "desktop/sysdef", "dev-host/sysdef",
  ]);
  assert.deepEqual(labels(" DES / Sys "), [
    "desktop/sysdef", "desk-test/tools-sysdef", "dev-host/sysdef",
  ]);
  assert.deepEqual(labels("dtop/sdf"), ["desktop/sysdef"]);
  assert.equal(labels("sys")[0], "laptop/sysdef");
  assert.deepEqual(labels("sde/dkt"), []);
});

test("the second slash lists tabs, then the third segment filters and ranks them", () => {
  assert.deepEqual(rows("lap/sys/"), [
    { id: "laptop/t1", label: "laptop/sysdef/foo", command: "tab.select", score: 2 },
  ]);
  assert.deepEqual(labels("des/sys/foo"), [
    "desktop/sysdef/foo", "desktop/sysdef/food", "dev-host/sysdef/foo",
  ]);
  assert.deepEqual(labels("des/sys/zzz"), []);
  assert.equal(rows("lap/sys")[0].command, "space.select");
  assert.equal(rows("lap/sys")[0].id, "laptop/s1");
});

test("Alt+Space opens the overlay in all layouts without replacing Go To", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  assert.equal(keys.global["alt-space"], "mod.open:tty-workspace-search");
  assert.equal(keys["layout:tty"]["alt-shift-f"], "mod.open:tty-picker");
});
