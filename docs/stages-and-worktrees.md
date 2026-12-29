# Stages and worktrees

Two ways to work on one project in parallel. Back to the [README](../README.md).

| | Stage | Worktree |
|---|---|---|
| What it is | A full copy in `/stage` | A git worktree inside the project |
| Nested repositories | Copied | A worktree of each, on a branch of the same name |
| Survives `project finish` | No, deleted; unapplied changes stop it | Yes |
| Changes come back | With `stage apply`, as uncommitted changes | As commits on its branch |

## Several agents on one project

A stage for each: `project stage make web 3`, give every agent the path of its own, then `project stage apply web 1 2 3`. Changes to different files, and to different places of one file, merge; a real conflict stops there and names the file.

## Making a stage

`stage make` copies the folder as it is: uncommitted changes, ignored files, symlinks as links. The stage's base is the project's `HEAD`, or with uncommitted changes the tree of them (kept in the stage as `refs/yena/stage-base`), so only what is changed in the stage is applied. A stage of a project that is not isolated is read-only too.

It first scans the tree. No symlinks are followed and `node_modules` contents are skipped. The limits are depth 6, 50 000 folders, 64 repos and 256 links; going over one fails. In the scan:

- **A git-ignored `node_modules` without tracked files** is not copied. The stage gets a `node_modules` of its own whose entries link to the original's packages (see [Packages](#packages)), and an `info/exclude` line in the owning repo's `.git`, so the stage's status stays clean. A `node_modules` that is tracked or holds tracked files is copied.
- **The git objects** are not copied: the stage reads the project's (`objects/info/alternates`). A repo that already borrows its objects is copied whole.
- **Git-ignored caches** (`.next`, `.turbo`, `.cache`, `__pycache__`, …) and yena's own data (`.yena`, `.yenapi`, `.hyena` at the top) are left out.
- **A nested git repo** (a folder that is the top level of its own repo) gets its `HEAD` recorded as its own base.
- **A folder yena may not read** (`EACCES`/`EPERM`, e.g. a project's own private data) is left out when git ignores it. One git does not ignore fails the stage, so its diff never reads the missing folder as deleted.

`finish` removes the links without touching the originals.

## Packages

`src/packages.ts`: a stage's or worktree's `node_modules` is a real folder; every package, every package of an `@scope` and every program of `.bin` in it is a link to the project's. So typecheck and tests work at once and it takes next to no disk.

- **Installing stays in the copy.** npm, yarn and pnpm replace the links with packages of the copy's own, at the cost of that disk space. (With one link for the whole folder, `npm ci` in a copy emptied the project's packages.)
- **A workspace package** (a link from `node_modules` to a folder of the project) points to the copy's own folder, so the copy runs its own code.
- **Left out:** what package managers and tools keep there for themselves (`.package-lock.json`, `.modules.yaml`, `.cache`, `.vite`).
- A package the project gets later does not show in copies made before.

## What is not applied yet

`stage list` compares every stage with its base: `no changes`, `applied`, `N changed files not applied`, or why it cannot tell (a new repository in the stage, a base that is gone). `applied` means that exactly these changes reached the project whole; an apply with conflicts does not count, for only you know when they are settled.

`finish` and `stage remove` delete nothing while a stage has changes that are not applied. `--force` deletes them.

## Applying a stage

`stage apply` requires the project to be isolated and, for every repo with changes, a top-level repo without unresolved conflicts. Uncommitted changes may stay in the project: other files are not touched, and a file both sides changed is merged.

1. **Read the stage,** no writes.
   - Recorded repos must be present, unrecorded repos in the stage are refused, and git dirs must be inside the stage.
   - For the outer repo and each nested one it takes everything changed since its base: commits and uncommitted work, untracked files included, ignored files not. It reads through a private index, so the stage's own index is untouched.
   - Nested repos and links are excluded from the outer patch.
2. **Check the targets** that have changes: real folders (no symlinks in the path), top level of a repo. Where the project has uncommitted changes in the same files, the merge is first tried in a separate index; a conflict in such a file refuses the stage. All failures are listed together and nothing is changed.
3. **Apply** with `git apply --3way` and unstage those files (what is staged in others stays staged), the outer repo first, then nested by path. A conflict or failure in one repo does not stop the others. The repos end up with plain uncommitted changes and no new commit.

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
- **Git-ignored `node_modules`** link to the project's packages, as in a stage, with relative links.
- **Nested repositories** (yena's modules) get a worktree each at the same place, on a branch of the same name, from their current commit; `--from` is for the project only. If one fails, all are undone. A submodule or a repository without commits is left out and named. `--no-nested` leaves out all.
- **Removing** checks every one of them first. The nested branches made with the worktree go with it, unless they have commits no other branch has.
- **What a chat bound to a worktree may write** is `worktreeWrites` of `src/public.ts`: the folder, the docs, and of every repository in it the objects, refs, logs and the worktree's own git data; no hooks, no config.
- **Not possible** for a project whose `.git` is not a folder (a submodule, a worktree itself).
- **The repository's hooks** do not run.

## Residual risks

- A stage copy cannot be cancelled midway and may take long for big folders; the assistant's command timeout still applies to the result.
- Git-ignored files of a stage are not applied and do not stop `finish`.
- Absolute symlinks inside a project point to the same targets from its stage.
- A program that writes into the files of one package (not a package manager) reaches the project's file through the link.
- Repos deeper than 6 levels are not found.
- After a conflict or failure in one repo the others stay applied (partial apply, by design; the report names each).
