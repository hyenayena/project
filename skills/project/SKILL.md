---
name: project
description: Make a project in /workplace writable and work on it safely - isolate, finish, stage copies and git worktrees for parallel work - with the project console command. Use before changing files of a project or its docs, when a write fails because the project is read-only, or when several branches or attempts are needed side by side.
commands: project
---

# Projects

Projects are the folders in `/workplace/<name>`; the docs of each are in the md hub, `…/md/projects/<name>/`. All of it is
read-only until isolated. Use the `project` console command (console tool `mcp__yena__run_command`).

## A piece of work
1. `project list` shows the projects, what is isolated now and the stages.
2. Settle with the user which projects the work touches, unless it is obvious, then `project isolate <name>…` for exactly
   those. It adds to what is isolated already, and holds across chats and restarts.
3. Work, commit, set the statuses of the task files.
4. `project finish` makes everything read-only again and deletes the stages. It ends the whole work session, other chats'
   projects included: look at `project list` first. It refuses while a stage has changes that were not applied, and names
   them: apply them, or ask the user before `--force`.

A write refused as "not isolated" needs step 2, not another way around. Console lines started from Bash do not see the
work session: use the console tool.

## Several versions side by side
| | Worktree | Stage |
|---|---|---|
| Make | `project worktree add <project> <branch> [--from <commit>]` | `project stage make <project> [<count>]` |
| What | a git worktree on its own branch, in `/workplace/<project>/.yena-worktrees/<branch>`, with one of every nested repository on a branch of that name | a full copy with uncommitted changes and nested repositories, in `/stage/…` |
| Bring back | commit there, in each repository you changed; merge with git | `project stage apply <project> <id>…`: uncommitted changes in the project |
| After `project finish` | stays | is deleted |

- Prefer a worktree for a branch; take a stage for an attempt to throw away, or when uncommitted changes must come along.
- Both commands print the path. `project stage list` tells which stages have changes that are not in the project yet.
- `project worktree list`; `project worktree remove <project> <branch>` keeps the branch and refuses uncommitted changes.
  A nested repository without new commits loses its branch. `--no-nested` with `add` leaves those repositories out.
- **Agents that change one project at the same time** get a stage each: make them in one call with a count, give every agent
  its path, then apply all the ids together.
- `stage apply` needs the project isolated. Uncommitted changes in it may stay and are merged; it refuses a stage that would
  conflict with them. A conflict with committed work leaves markers and names the files.
- `project stage remove <project> <id>…` deletes stages; it refuses changes that were not applied. `--force` in any of these
  loses work, so ask first.
- `node_modules` in both holds links to the project's packages. You may install there: it changes that copy only. A package
  added to a stage reaches the project as the change of `package.json` and the lock file; install in the project after it.

## Other
- `project new <name>` makes a project with docs only.
- `project rules [<name>]` shows which paths the user closed in a project. The user changes that file, not you.
- `diff` is the user's command; use `git -C <path> diff`.
