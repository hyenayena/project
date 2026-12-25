# Stages and worktrees

Two ways to work on one project in parallel. Back to the [README](../README.md).

| | Stage | Worktree |
|---|---|---|
| What it is | A full copy in `/stage` | A git worktree inside the project |
| Nested repositories | Copied | Not included |
| Survives `project finish` | No, deleted | Yes |
| Changes come back | With `stage apply`, as uncommitted changes | As commits on its branch |

## Making a stage

`stage make` copies the folder as it is: uncommitted changes, ignored files, symlinks as links. It records the project's `HEAD` as the stage's base. A stage of a project that is not isolated is read-only too.

It first scans the tree. No symlinks are followed and `node_modules` contents are skipped. The limits are depth 6, 50 000 folders, 64 repos and 256 links; going over one fails. In the scan:

- **A git-ignored `node_modules` without tracked files** is not copied. The stage gets an absolute symlink to the original (so typecheck and tests work there) and an `info/exclude` line in the owning repo's `.git`, so the stage's status stays clean. A `node_modules` that is tracked or holds tracked files is copied.
- **A nested git repo** (a folder that is the top level of its own repo) gets its `HEAD` recorded as its own base.
- **A folder yena may not read** (`EACCES`/`EPERM`, e.g. a project's own private data) is left out when git ignores it. One git does not ignore fails the stage, so its diff never reads the missing folder as deleted.

`finish` removes the links without touching the originals.

## Applying a stage

`stage apply` requires the project to be isolated and, for every repo with changes, a clean top-level repo (untracked files count).

1. **Read the stage,** no writes.
   - Recorded repos must be present, unrecorded repos in the stage are refused, and git dirs must be inside the stage.
   - For the outer repo and each nested one it takes everything changed since its base: commits and uncommitted work, untracked files included, ignored files not. It reads through a private index, so the stage's own index is untouched.
   - Nested repos and links are excluded from the outer patch.
2. **Check the targets** that have changes: clean, real folders (no symlinks in the path), top level of a repo. All failures are listed together and nothing is changed.
3. **Apply** with `git apply --3way` and unstage, the outer repo first, then nested by path. A conflict or failure in one repo does not stop the others. The repos end up with plain uncommitted changes and no new commit.

### What it reports

Conflicts leave markers.

- **No nested repos:** conflicts fail the command with the list of files; a stage with no changes says so.
- **Nested repos:** one line per repo (`  . : N files changed`, `  modules/x: conflicts in: …`, `  modules/y: not applied: …`) and the footer `Left uncommitted. The stage is kept.` The command fails when any repo had conflicts or failed.
- **A stage made before nested repos were recorded** (no `nested` in its record) applies only the outer repo, and says so when the stage has nested repos.

## Worktrees

`src/worktree.ts`: for several branches of one project side by side, e.g. a chat on each.

- **Inside the project,** so its isolation, sandbox and rules cover them (the rules module also judges a worktree's path as the project's own). `.git/info/exclude` keeps the folder out of `git status`, and stages leave it out.
- **Not in the state file:** git and the folder are the record, and `finish` keeps them.
- **Relative links** between a worktree and `.git`, so git works there on the computer too. The worktree is locked, so no `git worktree prune` drops it.
- **Git-ignored `node_modules`** are links to the project's own, as in a stage.
- **Not possible** for a project whose `.git` is not a folder (a submodule, a worktree itself).
- **The repository's hooks** do not run.

## Residual risks

- A stage copy cannot be cancelled midway and may take long for big folders; the assistant's command timeout still applies to the result.
- `finish` deletes stages whose changes were never applied.
- Absolute symlinks inside a project point to the same targets from its stage.
- `node_modules` in a stage is a link to the project's own: `npm install` (or anything else writing there) in a stage changes the real project, while it is isolated. No package installs in a stage.
- Repos deeper than 6 levels are not found.
- After a conflict or failure in one repo the others stay applied (partial apply, by design; the report names each).
