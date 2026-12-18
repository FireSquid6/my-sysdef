import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../mods/tty-tabs/worktree-popup.js", import.meta.url), "utf8");
const popupSource = await readFile(new URL("../mods/tty-tabs/terminal-popup.js", import.meta.url), "utf8");

function setup(result) {
  const calls = [], overlays = [], closed = [];
  const opened = Promise.withResolvers();
  const api = {
    closeOverlay: id => closed.push(id),
    openOverlay: spec => { overlays.push(spec); opened.resolve(); return "worktree-overlay"; },
    exec: async (command, [format, operation, ...args]) => {
      assert.equal(command, "hc");
      assert.equal(format, "--json");
      calls.push([operation, ...args]);
      const response = operation === "wait" ? await result : {
        run: { address: "laptop/t3" },
        get: { labels: { "sysdef.worktree": "/workspaces/branch" } }, rm: {},
      }[operation];
      assert.ok(response, operation);
      return { code: 0, stdout: JSON.stringify(response) };
    },
  };
  const helpers = new Function(...Object.keys(api), popupSource
    .replace(/^import .*;$/gm, "").replaceAll("export ", "")
    + "\nreturn { core, openTerminalPopup, waitForExit, ToolPopup };")(...Object.values(api));
  const dependencies = { ...api, ...helpers };
  const Popup = new Function(...Object.keys(dependencies), source
    .replace(/^import .*;$/gm, "").replace("export class", "return class"))(...Object.values(dependencies));
  return { calls, overlays, closed, opened: opened.promise, popup: new Popup(), tools: new helpers.ToolPopup() };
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

test("a tool popup stays open until its program exits, then closes and removes the terminal", async () => {
  const exit = Promise.withResolvers();
  const { calls, overlays, closed, opened, tools } = setup(exit.promise);
  const running = tools.launch("lazygit", "/source/project with spaces", "laptop");
  await opened;
  assert.deepEqual(calls[0], ["run", "--bg", "--no-parent", "--no-notify",
    "--cwd", "/source/project with spaces", "--on", "laptop", "--", "lazygit"]);
  assert.equal(overlays[0].layout.children[1].content.terminal, "laptop/t3");
  assert.deepEqual(closed, []);
  exit.resolve({ ended: true, exit_code: 0 });
  await running;
  assert.deepEqual(closed, ["worktree-overlay"]);
  assert.deepEqual(calls.at(-1), ["rm", "laptop/t3"]);
});

test("a failing tool still closes and removes its terminal", async () => {
  const { calls, closed, tools } = setup({ ended: true, exit_code: 1 });
  await assert.rejects(tools.launch("gh-dash"), /gh-dash exited with code 1/);
  assert.deepEqual(closed, ["worktree-overlay"]);
  assert.deepEqual(calls.at(-1), ["rm", "laptop/t3"]);
});
