import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-tabs/worktree-popup.js", import.meta.url), "utf8");

function setup(result) {
  const calls = [], overlays = [], closed = [];
  const api = {
    closeOverlay: id => closed.push(id),
    openOverlay: spec => { overlays.push(spec); return "worktree-overlay"; },
    exec: async (command, [format, operation, ...args]) => {
      assert.equal(command, "hc");
      assert.equal(format, "--json");
      calls.push([operation, ...args]);
      const response = {
        run: { address: "laptop/t3" }, wait: result,
        get: { labels: { "sysdef.worktree": "/workspaces/branch" } }, rm: {},
      }[operation];
      assert.ok(response, operation);
      return { code: 0, stdout: JSON.stringify(response) };
    },
  };
  const Popup = new Function(...Object.keys(api), source
    .replace(/^import .*;$/gm, "").replace("export class", "return class"))(...Object.values(api));
  return { calls, overlays, closed, popup: new Popup() };
}

test("successful worktree run stays on the selected machine and opens through Alt+O", async () => {
  const { calls, overlays, closed, popup } = setup({ ended: true, exit_code: 0 });
  await popup.run("/source/project", "laptop");
  assert.deepEqual(calls[0].slice(4, 10), ["--cwd", "/source/project", "--label", "sysdef.worktree.popup=1", "--on", "laptop"]);
  assert.deepEqual(calls.slice(1).map(([operation, address]) => [operation, address]), [
    ["wait", "laptop/t3"], ["get", "laptop/t3"], ["rm", "laptop/t3"],
  ]);
  assert.deepEqual(closed, ["worktree-overlay"]);
  assert.equal(overlays[1].mod, "source-picker");
  assert.deepEqual(overlays[1].props.project, { folder: "/workspaces/branch", machine: "laptop" });
});

test("cancellation closes and removes the temporary terminal without opening a project", async () => {
  const { calls, overlays, closed, popup } = setup({ ended: true, exit_code: 130 });
  await popup.run("/source/project", "");
  assert.deepEqual(calls.map(([operation]) => operation), ["run", "wait", "rm"]);
  assert.deepEqual(closed, ["worktree-overlay"]);
  assert.equal(overlays.length, 1);
});
