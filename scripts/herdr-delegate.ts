#!/usr/bin/env bun
import { launchProject } from "../herdr/mods/source-picker/project-launch.js";
import { WorktreeRepository } from "./worktree-model";

function exec(program: string, args: string[]) {
  const result = Bun.spawnSync([program, ...args], { stdin: "ignore" });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function json(program: string, args: string[]) {
  const result = exec(program, args);
  if (result.code !== 0) throw new Error(result.stderr || result.stdout || `${program} failed`);
  return JSON.parse(result.stdout);
}

async function main(args: string[]) {
  const [mode, name = "", task = "", branch = ""] = args;
  const same = mode === "same" && args.length === 3;
  const separate = mode === "branch" && args.length === 4 && branch;
  if ((!same && !separate) || !task.trim()) {
    throw new Error('Usage: herdr-delegate.ts same pi-name "brief" | branch pi-name "brief" <branch>');
  }
  if (name.length > 32 || !/^pi-[a-z0-9]+(?:-[a-z0-9]+)?$/.test(name)) {
    throw new Error("Use a name like pi-review-parser (one or two words, up to 32 characters).");
  }
  const brief = `Task: ${task}`;
  if (same) {
    if (!process.env.HC_TERMINAL_ID) throw new Error("Start same-branch helpers from a Herdr terminal.");
    const pi = Bun.which("pi");
    if (!pi) throw new Error("Pi is not installed on this machine.");
    return json("hc", ["run", "--json", "--bg", "--name", name, "--cwd", process.cwd(),
      "--", pi, "--", brief]);
  }

  const repo = new WorktreeRepository(process.cwd());
  const head = repo.bases().find(ref => ref.kind === "head");
  if (!head) throw new Error("The source checkout has no commit to use as a base.");
  const current = repo.worktrees().find(tree => tree.path === repo.root);
  if (current?.branch === branch) throw new Error("Use same mode for the current branch.");
  const plan = repo.branches().some(ref => ref.name === branch)
    ? repo.planExisting(branch) : repo.planNew(branch, head);
  const layout = json("herdr-app", ["ls"]);
  if (layout.spaces.some((space: { machine: string | null; folder: string }) =>
    !space.machine && space.folder === plan.folder)) {
    throw new Error(`A workspace already exists for ${plan.folder}. Inspect it before delegating again.`);
  }
  const { folder, dirty } = repo.apply(plan);
  if (dirty) throw new Error(`Worktree ${folder} has uncommitted changes. Inspect it before delegating.`);
  try {
    const workspace = await launchProject({ folder, name: `${repo.name}:${branch}`,
      agentArgv: ["pi"], agentTask: brief, agentTabName: name }, { exec });
    return { branch, folder, ...workspace };
  } catch (error) {
    throw new Error(`Worktree retained at ${folder}. ${String(error)}`);
  }
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
