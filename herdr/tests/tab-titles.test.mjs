import { test } from "node:test";
import assert from "node:assert/strict";
import { tabTitles } from "../mods/tty-tabs/titles.js";

const terminal = (id, name) => ({ id, name, named: true });
const agent = (tab, address, key) => ({ tab, address, program: { key, agent: true } });
const labels = result => Object.fromEntries(result.titles);
const paneTabs = new Set(["a", "b", "c"]);

test("agent aliases are per program and survive tab order changes, reloads, splits, and exits", () => {
  const tabs = [terminal("a", "term1"), terminal("b", "term2"), terminal("c", "term3")];
  const pi = agent("a", "t1", "pi"), claude = agent("b", "t2", "claude-code"), other = agent("c", "t3", "pi");
  const started = tabTitles(tabs, paneTabs, [pi, claude, other]);
  assert.deepEqual(labels(started), { a: "pi-1", b: "claude-1", c: "pi-2" });
  const split = agent("a", "t4", "codex");
  const updated = tabTitles([...tabs].reverse(), paneTabs, [split, other, pi], JSON.parse(JSON.stringify(started.state)));
  assert.deepEqual(labels(updated), { a: "pi-1 +1", b: "term2", c: "pi-2" });
  const exited = tabTitles(tabs, paneTabs, [other, split], updated.state);
  assert.deepEqual(labels(exited), { a: "codex-1", b: "term2", c: "pi-2" });
  assert.deepEqual(labels(tabTitles(tabs, paneTabs, [], exited.state)), { a: "term1", b: "term2", c: "term3" });
});

test("manual names win, including changes to another term number; unnamed agent tabs regain a shell label", () => {
  const tabs = [terminal("a", "term1"), terminal("b", "Fix parser"), { id: "c", name: "3", named: false }, { id: "web", name: "4", named: false }];
  const list = [agent("a", "t1", "pi"), agent("b", "t2", "pi"), { tab: "c", address: "t3", app: "claude-code" }];
  const started = tabTitles(tabs, paneTabs, list);
  assert.deepEqual(labels(started), { a: "pi-1", c: "claude-1" });
  tabs[0].name = "term8";
  const renamed = tabTitles(tabs, paneTabs, list, started.state);
  assert.deepEqual(labels(renamed), { c: "claude-1" });
  assert.deepEqual(labels(tabTitles(tabs, paneTabs, [], renamed.state)), { c: "term2" });
});
