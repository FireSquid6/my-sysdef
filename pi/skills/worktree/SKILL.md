---
name: worktree
description: Find, reuse, or create local Git worktrees non-interactively using sysdef's worktree conventions. Load when asked to work in a separate checkout, open a branch worktree, or create one for an issue.
---

# Local Git worktrees

Use Git directly. `worktree.ts` is the human-only picker; don't call it, allocate a TTY for it, or script its prompts. This workflow works on the machine running Pi and does not launch Pi or Herdr.

## Find the repository and refs

1. From the starting directory, use `git rev-parse --show-toplevel`. Fail if outside Git. From that root, follow `git rev-parse --show-superproject-working-tree` repeatedly to the outermost parent, if any. Run the remaining repository commands there (`git -C "$repo" …`); unset inherited Git repo/index overrides such as `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, and `GIT_INDEX_FILE` so discovery follows the directory.
2. Use `git worktree list --porcelain -z` to find registered checkouts; the first record is the primary checkout. Inspect `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none` in the source checkout. Leave uncommitted files alone and tell the user they won't be copied into a new worktree.
3. For a fresh origin branch list, the human flow runs `git fetch --prune origin '+refs/heads/*:refs/remotes/origin/*'`. This updates cached refs. Use non-interactive credentials (`GIT_TERMINAL_PROMPT=0` for Git); don't sit at a credential prompt. If origin is missing or fetch fails, say so and ask before relying on cached refs unless the user already authorized that fallback. When an explicit local branch or commit is sufficient, no fetch is needed.

## Pick and validate the operation

- Take the branch from the request; ask if it's unclear. For issue work, use `gh` if issue details are needed and suggest `issue/<number>-<title-slug>` (lowercase ASCII words separated by hyphens, title slug up to 70 characters; omit the suffix if empty). Don't modify the issue.
- Require a literal branch name: reject leading `-`, and require `git check-ref-format --branch "$branch"` to succeed and echo exactly the supplied name. Look up exact refs under `refs/heads/` and `refs/remotes/origin/`, not ambiguous short names. Prefer the local branch if both exist.
- If the branch already has a registered worktree, reuse it, even if it's the primary checkout, outside the normal location, or dirty. Verify the path exists and its canonical `git rev-parse --path-format=absolute --git-common-dir` matches the selected repo's. Report ambiguity, a missing/prunable entry, or a mismatch instead of repairing or pruning it.
- For a genuinely new branch, reject a name already present locally or on origin. Use the requested base or propose freshly fetched `origin/main`, then cached `origin/HEAD`'s target, then an unambiguous local `main` or `master`. If no base is clear, ask; don't silently use HEAD. Resolve the chosen base to an exact commit with `git rev-parse --verify --end-of-options "${base}^{commit}"` before creating anything.

## Create only if needed

Use `~/worktrees/<primary-checkout-directory-name>/<branch>` for new checkouts, preserving slashes in the branch name. If that repository folder is non-empty but none of this repository's registered worktrees are inside it, another repository with the same directory name owns it: use `~/worktrees/<name>-<first 8 hex characters of sha256(primary checkout path)>/<branch>` instead. Check that the normalized path stays under the repository's worktree directory, that resolved ancestors don't escape it via symlinks (and that the repository directory stays under the resolved `~/worktrees`), and that the destination doesn't already exist, even as a dangling symlink. Create only the parent directories, then recheck the path, branch refs, and registrations just before adding. Stop if anything changed. Don't overwrite or force checkout.

With the operation authorized and the repository selected, use the matching command:

| Branch | Command |
| --- | --- |
| Existing local | `git worktree add -- "$destination" "$branch"` |
| Origin only | `git worktree add --track -b "$branch" -- "$destination" "refs/remotes/origin/$branch"` |
| New from chosen base | `git worktree add --no-track -b "$branch" -- "$destination" "$commit"` |

Leave an existing branch's upstream untouched; a new branch gets no upstream. Git's configured hooks still apply. If creation fails, inspect the registration, branch, and destination and report any partial state; don't auto-delete, roll back, or retry with `--force`. This workflow doesn't stash, reset, push, move changes, or remove worktrees.

On success, report whether the worktree was created or reused, its absolute path, and whether it is dirty. Run subsequent commands in that path explicitly; creating a worktree doesn't change the calling shell's directory.
