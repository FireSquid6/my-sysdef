import { test } from "node:test";
import assert from "node:assert/strict";
import { gitProject, homeGrid, moveSelection, workspacePath } from "../mods/tty-home/model.js";

const space = (id, machine, folder) => ({ id, name: id, machine, folder });

test("linked worktrees share a cell and clones with the same origin share a row", async () => {
  const main = space("main", null, "/src/project");
  const worktree = space("topic", null, "/trees/unrelated-directory-name");
  const remote = space("remote", "box", "/home/me/project");
  const other = space("other", "box", "/home/me/other/project");
  const spaces = [main, worktree, remote, other];
  const projects = new Map();
  for (const s of spaces) {
    const common = s === worktree ? `${main.folder}/.git` : `${s.folder}/.git`;
    const url = s === remote ? "git@EXAMPLE.com:owner/project.git" : s === other
      ? "https://example.com/different/project" : "https://example.com/owner/project";
    const exec = async (command, args, options) => {
      assert.equal(command, "git");
      assert.equal(options.cwd, s.folder);
      assert.equal(options.on, s.machine);
      return { code: 0, stdout: `${args[0] === "rev-parse" ? common : url}\n` };
    };
    projects.set(workspacePath(s), await gitProject(exec, s));
  }
  const grid = homeGrid(spaces, [{ name: null }, { name: "box" }, { name: "offline" }], projects);
  assert.deepEqual(grid.columns, [null, "box", "offline"]);
  assert.equal(grid.rows.length, 2);
  assert.deepEqual(grid.rows[0].cells, [[main, worktree], [remote], []]);
  assert.deepEqual(grid.rows[1].cells, [[], [other], []]);
});

test("ssh URLs with a port group with scp-style remotes of the same repository", async () => {
  const keys = [];
  for (const url of ["ssh://git@example.com:22/owner/project.git", "git@example.com:owner/project.git"]) {
    const exec = async (_command, [sub]) => ({ code: 0, stdout: `${sub === "rev-parse" ? "/x/.git" : url}\n` });
    keys.push(await gitProject(exec, space("s", null, "/x")));
  }
  assert.equal(keys[0].id, keys[1].id);
});

test("without origin Git worktrees use their common directory; non-Git spaces use their folder", async () => {
  const main = space("main", null, "/src/project");
  const worktree = space("topic", null, "/trees/topic");
  const one = space("one", null, "/src/plain");
  const two = space("two", null, "/src/plain");
  const exec = async (_command, [sub]) => ({ code: sub === "rev-parse" ? 0 : 1, stdout: "/src/project/.git\n" });
  const projects = new Map(await Promise.all([main, worktree].map(async s => [workspacePath(s), await gitProject(exec, s)])));
  assert.deepEqual(homeGrid([main, one, worktree, two], [], projects).rows.map(row => row.cells[0]), [[one, two], [main, worktree]]);
});

test("Vim movement crosses empty columns and rows and reaches worktrees inside a cell", () => {
  const [main, topic, remote, notes, draft] = ["main", "topic", "remote", "notes", "draft"].map(id => ({ id }));
  const rows = [{ cells: [[main, topic], [], [remote]] }, { cells: [[], [notes, draft], []] }];
  assert.equal(moveSelection(rows, undefined, "down"), "main");
  assert.equal(moveSelection(rows, "main", "down"), "topic");
  assert.equal(moveSelection(rows, "topic", "right"), "remote");
  assert.equal(moveSelection(rows, "remote", "down"), "notes");
  assert.equal(moveSelection(rows, "notes", "down"), "draft");
  assert.equal(moveSelection(rows, "draft", "down"), "draft");
  assert.equal(moveSelection(rows, "notes", "up"), "topic");
  assert.equal(moveSelection([], undefined, "down"), undefined);
});
