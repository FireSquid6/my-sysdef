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

test("bare and scoped searches include live pane-less children and target their terminal IDs", () => {
  const panes = [{ terminal: "laptop/core-parent", tab: "laptop/t1" }];
  const terminals = [
    { address: "laptop/middle", parent: "laptop/core-parent", state: "live", name: "pi-root" },
    { address: "laptop/child", parent: "laptop/middle", state: "live", name: "pi-review-tests" },
    { address: "laptop/dead", parent: "laptop/middle", state: "exited", name: "pi-review-old" },
  ];
  for (const query of ["rvw", "lap/sys/rvw"]) {
    assert.deepEqual(searchRows(spaces, "desktop", query, terminals, panes).map(({ score, ...row }) => row), [
      { id: "laptop/child", label: "laptop/sysdef/pi-review-tests", command: "terminal.peek" },
    ]);
  }
  assert.equal(searchRows(spaces, "desktop", "des/sys/rvw", terminals, panes).length, 0);
});

test("child picker lists only live children belonging to the current workspace", () => {
  const panes = [{ terminal: "desktop-parent", tab: "t1" }, { terminal: "laptop-parent", tab: "laptop/t1" }];
  const terminals = [
    { address: "root", parent: "desktop-parent", state: "live", name: "pi-run" },
    { address: "child", parent: "root", state: "live", name: "pi-review" },
    { address: "other", parent: "laptop-parent", state: "live", name: "pi-other" },
    { address: "dead", parent: "desktop-parent", state: "exited", name: "pi-old" },
  ];
  const pick = query => searchRows(spaces, "desktop", query, terminals, panes, "s1");
  assert.deepEqual(pick("").map(row => row.label), ["pi-run", "pi-review"]);
  assert.deepEqual(pick("rvw").map(row => row.id), ["child"]);
  assert.deepEqual(pick("other"), []);
});

test("search, child picker, and pane menu have separate shortcuts", async () => {
  const keys = JSON.parse(await readFile(new URL("../keys.json", import.meta.url), "utf8"));
  assert.equal(keys.global["alt-shift-enter"], "mod.open:tty-workspace-search");
  assert.equal(keys.global["alt-space"], undefined);
  for (const [scope, bindings] of Object.entries(keys)) {
    if (scope !== "global") assert.equal(bindings["alt-shift-enter"], undefined, scope);
  }
  assert.equal(keys.global["ctrl-space"], undefined);
  assert.equal(keys["layout:tty"]["ctrl-space"], "mod.open:tty-pane-commands");
  assert.equal(keys["layout:tty"]["ctrl-shift-space"], "tty-tabs.children");
  assert.equal(keys["layout:tty"]["alt-escape"], "tty-tabs.close-peek");
  assert.equal(keys["layout:tty"]["alt-shift-f"], "mod.open:tty-picker");
});
