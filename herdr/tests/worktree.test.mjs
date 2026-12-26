import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-worktree/main.js", import.meta.url), "utf8");

function load(api) {
  const names = ["View", "div", "v_flex", "h_flex", "InputState", "Input", "Scrollbar", "reportContext", "run", "props", "closeOverlay", "theme", "spaces", "panes", "exec", "home"];
  const values = names.map((name) => api[name] ?? (name === "View" ? class {} : () => {}));
  return new Function(...names, source
    .replace(/^import .*;$/gm, "")
    .replace("export default class Worktree", "const Worktree = class Worktree")
    + "\nreturn { repoOf, slug, Worktree };")(...values);
}

const gitAt = (answers) => async (_cmd, args, { cwd }) => {
  const key = `${cwd} ${args.join(" ")}`;
  const hit = Object.entries(answers).find(([pattern]) => key.endsWith(pattern));
  return hit ? { code: 0, stdout: hit[1] } : { code: 1, stdout: "", stderr: `unexpected ${key}` };
};

test("repoOf treats submodules as main checkouts and linked worktrees as linked", async () => {
  const exec = gitAt({
    "/r rev-parse --show-toplevel": "/r\n",
    "/r rev-parse --path-format=absolute --git-dir --git-common-dir": "/r/.git\n/r/.git\n",
    "/r/sub rev-parse --show-toplevel": "/r/sub\n",
    "/r/sub rev-parse --path-format=absolute --git-dir --git-common-dir": "/r/.git/modules/sub\n/r/.git/modules/sub\n",
    "/wt rev-parse --show-toplevel": "/wt\n",
    "/wt rev-parse --path-format=absolute --git-dir --git-common-dir": "/r/.git/worktrees/wt\n/r/.git\n",
  });
  const { repoOf } = load({ exec });
  assert.deepEqual(await repoOf("/r"), { top: "/r", main: "/r", name: "r", linked: false });
  assert.deepEqual(await repoOf("/r/sub"), { top: "/r/sub", main: "/r/sub", name: "sub", linked: false });
  assert.deepEqual(await repoOf("/wt"), { top: "/wt", main: "/r", name: "r", linked: true });
});

test("slug keeps letters from any script and gives symbol-only branches distinct folders", () => {
  const { slug } = load({});
  assert.equal(slug("feat/über cool"), "feat-über-cool");
  assert.match(slug("+++"), /^branch-[0-9a-f]{8}$/);
  assert.notEqual(slug("+++"), slug("---"));
});

function removal({ lockLine = "", space = { id: "s1", tabs: [] }, linked = true } = {}) {
  const calls = [];
  const exec = async (_cmd, args) => {
    calls.push(args.join(" "));
    if (args.includes("status")) return { code: 0, stdout: "" };
    if (args.includes("config")) return { code: 1, stdout: "" };
    if (args.includes("--absolute-git-dir")) return { code: 0, stdout: "/r/.git/worktrees/wt" };
    if (args.includes("list")) return { code: 0, stdout: `worktree /r\nHEAD 1\nbranch refs/heads/main\n\nworktree /wt\nHEAD 2\nbranch refs/heads/x${lockLine}\n` };
    if (args.includes("remove")) return { code: 0, stdout: "" };
    return { code: 1, stdout: "" };
  };
  const run = (...args) => calls.push(args);
  const { Worktree } = load({ exec, run, props: () => ({ action: "remove" }), spaces: () => (space ? [space] : []) });
  const view = new Worktree();
  view.on = null;
  view.repo = { top: "/wt", main: "/r", name: "r", linked };
  view.dirty = false;
  view.unpushed = [];
  view.space = () => space ?? undefined;
  return { view, calls };
}

test("a locked worktree is refused before its space is closed", async () => {
  const { view, calls } = removal({ lockLine: "\nlocked on a USB drive" });
  assert.equal(await view.remove(), "This worktree is locked: on a USB drive");
  assert.ok(!calls.some((c) => Array.isArray(c) && c[0] === "space.close"));
  assert.ok(!calls.some((c) => typeof c === "string" && c.includes("worktree remove")));
});

test("removal closes the space, then removes the worktree; a missing space is not an error", async () => {
  const withSpace = removal();
  assert.equal(await withSpace.view.remove(), "");
  const close = withSpace.calls.findIndex((c) => Array.isArray(c) && c[0] === "space.close");
  const remove = withSpace.calls.findIndex((c) => typeof c === "string" && c.startsWith("worktree remove"));
  assert.ok(close >= 0 && remove > close);

  const noSpace = removal({ space: null });
  assert.equal(await noSpace.view.remove(), "");
});

test("Enter on a main checkout's remove dialog does nothing", async () => {
  const { view, calls } = removal({ linked: false });
  view.busy = false;
  await view.work({ notify() {} });
  assert.deepEqual(calls, []);
});
