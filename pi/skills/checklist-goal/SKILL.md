---
name: checklist-goal
description: Run a pi-goal-x objective as a manager with a durable, verified, committed checklist. Start with /checklist-goal <objective>.
disable-model-invocation: true
---

# Checklist goal

Use the active pi-goal-x goal for continuation and blocking. The checklist is the source of truth for the work, not chat history or a second copy in the goal's task tree. If no checklist goal is active, ask the user to start `/checklist-goal <objective>` rather than starting an unmanaged run.

## Set up and plan

- Find the Git repo root, inspect its instructions and Git status, and establish the task branch and push destination. Prefer a topic branch. Preserve unrelated staged and unstaged work. Do not switch branches in a shared checkout, push to a default/protected branch without explicit permission, change a remote to bypass a restriction, or force-push. Resolve setup safely if possible; ask if ownership or the destination is unclear.
- Create `.goals/<goal-slug>.md` at the repo root on the task branch. Pick a unique name, never overwrite another goal, and keep it tracked so it survives compaction and can travel with the branch. Record the objective, branch, and ordered Markdown checkboxes with stable IDs, expected outcomes, and observable acceptance checks. Include a final integration-check item if the individual checks don't cover the whole objective. Keep secrets and private transcripts out of the file.
- On every continuation, reread the file and reconcile it with the branch and the last push before assigning more work. If the plan changes, amend unchecked items and add missing ones; explain why an item was superseded and preserve completed evidence. Don't drop unfinished requirements just to finish the goal.

## Manage one step at a time

1. **Delegate.** Load `herdr-orchestration` and use bounded Herdr children in the same task checkout by default, so they can read the current checklist even before the first push. Give each child the checklist path, one step ID, allowed files, and acceptance checks. Only the child implements and runs verification for that step. Ask for changed paths, exact checks and results, and any limits or blockers. Do not let children edit the checklist, delegate onward, commit, or push. If a correction or independent check is needed, assign another child scoped to that same step.
2. **Accept evidence.** Inspect the diff and the child's evidence against the checklist. The manager may read files, coordinate, maintain the checklist, and do Git bookkeeping, but must not write or fix implementation or test code or run acceptance checks itself. Send incomplete work back to a scoped child. Close only the children you launched, after collecting their results.
3. **Record, commit, push.** Check off only the verified item and record its evidence in the checklist. Stage only the step's changes and the checklist; review the staged diff to exclude unrelated work. Commit them together and push that commit to the agreed task branch before assigning the next step. If a commit or push fails, preserve the working tree/local commit and resolve that checkpoint before advancing. Never treat a local commit as a successful push.

## Block or finish

- On a blocker, identify the cause and try reasonable, safe remedies. Delegate any required code or test changes to a child. Don't repeat a failed attempt without new information or bypass confirmations, permissions, or branch protections.
- If there is no safe path forward or a human decision/action is needed, leave unverified items unchecked. Record the blocker in the checklist when safe, then call `update_goal` with `status: "blocked"`, the reason, and attempted actions. Ask for the specific help needed and stop assigning work. After `/goal-resume`, reread the checklist and resume at the unresolved checkpoint rather than repeating completed work.
- When every required item is verified and the last commit has been pushed, call `update_goal` with `status: "complete"`. If pi-goal-x's auditor finds a real gap, record it and delegate the missing work. Report the checklist path, branch, and final commit.
