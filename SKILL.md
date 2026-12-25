---
name: project
description: Make a project in /workplace writable and work on it safely - isolate, finish, stage copies and git worktrees for parallel work - with the project console command. Use before changing files of a project or its docs, when a write fails because the project is read-only, or when several branches or attempts are needed side by side.
---

# Projects

Projects are the folders in `/workplace/<name>`; the docs of each are in the md hub, `…/md/projects/<name>/`. All of it is
read-only until isolated. Use the `project` console command (console tool `mcp__yena__run_command`).

## A piece of work
1. `project list` shows the projects, what is isolated now and the stages.
2. Settle with the user which projects the work touches, unless it is obvious, then `project isolate <name>…` for exactly
   those. It adds to what is isolated already, and holds across chats and restarts.
3. Work, commit, set the statuses of the task files.
4. `project finish` makes everything read-only again **and deletes every stage, applied or not**. It ends the whole work
   session, other chats' projects included: look at `project list` first.

A write refused as "not isolated" needs step 2, not another way around. Console lines started from Bash do not see the
work session: use the console tool.

## Several versions side by side
| | Worktree | Stage |
|---|---|---|
| Make | `project worktree add <project> <branch> [--from <commit>]` | `project stage make <project>` |
| What | a git worktree on its own branch, in `/workplace/<project>/.yena-worktrees/<branch>` | a full copy with uncommitted changes and nested repositories, in `/stage/…` |
| Bring back | commit there; merge with git | `project stage apply <project> <id>`: uncommitted changes in the project |
| After `project finish` | stays | is deleted |

- Prefer a worktree for a branch; take a stage for an attempt to throw away, or when nested repositories matter.
- Both commands print the path. `project worktree list`; `project worktree remove <project> <branch>` keeps the branch and
  refuses uncommitted changes. `--force` loses them, so ask first.
- `stage apply` needs the project isolated and clean. On a conflict it leaves markers and names the files.
- `node_modules` in both is a link to the project's own: do not install packages there.

## Other
- `project new <name>` makes a project with docs only.
- `project rules [<name>]` shows which paths the user closed in a project. The user changes that file, not you.
- `diff` is the user's command; use `git -C <path> diff`.
