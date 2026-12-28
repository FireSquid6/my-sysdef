import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-tabs/browser.js", import.meta.url), "utf8");
const via = "ssh -F ~/.ssh/herdr-onboard/config me@box.example.net";
const remote = ["box", "--ssh-config", "/home/me/.ssh/herdr-onboard/config", "--ssh-to", "me@box.example.net"];

function setup({ machine = null, machines = [{ name: "box", via: true, target: via }], results = [] } = {}) {
  const calls = [], notices = [], tasks = [], opened = [];
  let active = machine;
  const api = {
    spaces: () => [{ machine: "wrong", active: false }, { machine: active, active: true }],
    hc: async () => ({ code: 0, stdout: JSON.stringify({ machines }), stderr: "" }),
    exec: async (command, args, options) => {
      calls.push(args);
      assert.equal(command, "herdr-browser");
      assert.ok(options.timeout > 30_000);
      const result = results.shift() ?? { code: 0 };
      if (result instanceof Error) throw result;
      return { stdout: "", stderr: "", ...result };
    },
    home: () => "/home/me", notify: notice => notices.push(notice),
    run: (name, args) => opened.push([name, args]),
  };
  const { BrowserWindows, sshOptions } = new Function(...Object.keys(api), `${source
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "")}; return { BrowserWindows, sshOptions };`)(...Object.values(api));
  const cx = { spawn: work => tasks.push(work(cx)) };
  const settle = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
  return { browser: new BrowserWindows(), sshOptions, cx, settle, calls, notices, opened, show: next => { active = next; } };
}

test("a local workspace uses this computer's browser", async () => {
  const s = setup();
  s.browser.open(s.cx, { window: true });
  await s.settle();
  assert.deepEqual(s.calls, [["new", "--window"]]);
  assert.deepEqual(s.notices, []);
});

test("a browser tab opens as a pane for the workspace's machine", async () => {
  const s = setup({ machine: "box" });
  s.browser.open(s.cx);
  s.show(null);
  s.browser.open(s.cx);
  await s.settle();
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.opened.map(([name, { mod, props }]) => [name, mod, props.machine]),
    [["tab.new", "browser-pane", "box"], ["tab.new", "browser-pane", null]]);
  assert.notEqual(s.opened[0][1].props.id, s.opened[1][1].props.id);
});

test("a browser split opens to the right on the workspace's machine", () => {
  const s = setup({ machine: "box" });
  s.browser.open(s.cx, { split: true });
  const [[command, { direction, mod, props }]] = s.opened;
  assert.deepEqual([command, direction, mod, props.machine], ["pane.split", "right", "browser-pane", "box"]);
  assert.ok(props.id);
});

test("a remote workspace uses its machine's browser through Herdr's own SSH route", async () => {
  const s = setup({ machine: "box" });
  s.browser.open(s.cx, { window: true });
  s.show(null);
  await s.settle();
  assert.deepEqual(s.calls, [["new", ...remote, "--window"]]);
});

test("only plain SSH routes are accepted", () => {
  const { sshOptions } = setup();
  assert.deepEqual(sshOptions({ via: false, target: "me@box" }, "/h"), ["--ssh-to", "me@box"]);
  assert.deepEqual(sshOptions({ via: true, target: "ssh box" }, "/h"), ["--ssh-to", "box"]);
  for (const target of ["fly ssh console -a x", "ssh -p 22 box", "ssh -F a -oProxyCommand=x", "ssh box; id", undefined]) {
    assert.equal(sshOptions({ via: true, target }, "/h"), null, target);
  }
  assert.equal(sshOptions({ network: true, target: "box" }, "/h"), null);
});

test("a browser held by another computer moves only when its notice is clicked", async () => {
  const s = setup({ machine: "box", results: [{ code: 3, stderr: "herdr-browser: The browser is open on other" }] });
  s.browser.takeOver(s.cx);
  s.browser.open(s.cx, { window: true });
  await s.settle();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.notices[0].action, { name: "tty-tabs.browser-take-over" });
  s.show(null);
  s.browser.takeOver(s.cx);
  s.browser.takeOver(s.cx);
  await s.settle();
  assert.deepEqual(s.calls.slice(1), [["new", ...remote, "--window", "--take-over"]]);
});

test("failures are shown, and later requests still run", async () => {
  const s = setup({ results: [{ code: 255, stderr: "herdr-browser: Could not reach box\n" }, new Error("not installed")] });
  for (let i = 0; i < 3; i++) s.browser.open(s.cx, { window: true });
  await s.settle();
  assert.equal(s.calls.length, 3);
  assert.deepEqual(s.notices.map(notice => notice.body), ["Could not reach box", "not installed"]);
});

test("a machine Herdr no longer knows is reported", async () => {
  const s = setup({ machine: "gone" });
  s.browser.open(s.cx, { window: true });
  await s.settle();
  assert.deepEqual(s.calls, []);
  assert.match(s.notices[0].body, /gone/);
});
