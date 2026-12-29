# project

Lets yena work on projects other than itself, without touching the ones a change is not about. Every project is read-only until you isolate it for the work session.

| | |
|---|---|
| Category | `dev` |
| Commands | `project`, `diff` |
| Skill | [skills/project/SKILL.md](skills/project/SKILL.md), how an assistant uses it |
| Depends on | `core`, `md` (`hubDirFor`); `git` on `PATH` |
| Data | `<YENA_DATA>/project/`: `state.json` (the work session) and `rules/` |
| Not exported | `state.json` (this machine's work session: isolated projects and stage paths) |
| For other modules | `src/public.ts` |

**More detail**

| Read | When you need |
|---|---|
| [docs/stages-and-worktrees.md](docs/stages-and-worktrees.md) | How stages are copied and applied, how worktrees are linked |
| [docs/read-only.md](docs/read-only.md) | How the read-only rule is enforced, the state file, the public entry, project rules files, residual risks |

## Terms

| Term | Meaning |
|---|---|
| Project | A folder mounted in `/workplace/<name>` (compose: `${YENA_WORKPLACE:-./workplace}:/workplace`) |
| Docs | Each project's docs in the md hub, `<YENA_DATA>/md/projects/<name>/`. A project may have docs only, with no folder in `/workplace` |
| Isolated | Writable for the work session: the project's folder, its docs and its stages |
| Stage | A copy of a project in `/stage/<name>-stage-<session>-<id>` (inside the container only), for parallel work on one project |
| Worktree | A git worktree inside the project, for several branches side by side |
| Work session | From the first `isolate` or `stage make` until `finish` |

## Workflow

1. **Settle which projects a change touches.** The user says so, or the chat asks, unless it is obvious.
2. **`project isolate <name>…`** exactly those.
3. **Work.** For parallel work on one project (e.g. different branches) use stages (one for each agent that changes it), merged back with `stage apply`, or worktrees.
4. **`project finish`** when the work is done.

The details are in the md hub (`CLAUDE.md`).

The work session is not tied to a chat: it survives new chats and yena restarts. Its id (8 hex) is part of every stage path. Stage ids count up from 1 within a session and are never reused, even when a copy fails.

## Commands

`project` or `project help` shows the generated help; `stage` and `worktree` have nested subcommands (`project stage help`).

### Projects and the session

| Command | Assistant | What it does |
|---|---|---|
| `project list` | safe | Projects (files / docs), which are isolated, their stages, the work session |
| `project new <name>` | confirm | Creates a docs-only project: an empty docs folder, no folder in `/workplace`. Refuses a name that is already a project. The new project is not isolated |
| `project isolate <name>…` | confirm | Makes the projects writable for the work session: folder, docs folder (created when missing) and stages. Adds to what is already isolated |
| `project finish [--force]` | confirm | Ends the work session: every project read-only again, all its stages deleted. Refuses while a stage has changes that were not applied. The answer names the projects whose docs and task files are read-only again |
| `project rules [<name>]` | safe | Shows a project's rules file (sanitized), or lists which projects have one |

### Stages and worktrees

| Command | Assistant | What it does |
|---|---|---|
| `project stage make <name> [<count>]` | safe | Copies the project folder into a new stage, or up to 8, and prints only their absolute paths, one a line |
| `project stage list [<name>]` | safe | The stages with their folders, and which have changes that are not in the project yet |
| `project stage apply <name> <stageid>…` | confirm | Merges the stages' changes into `/workplace/<name>` as uncommitted changes, one after another, up to the first that fails; the stages are kept |
| `project stage remove <name> <stageid>… [--force]` | confirm | Deletes stages. Refuses changes that were not applied without `--force` |
| `project worktree add <name> <worktree> [--from <commit>] [--no-nested]` | confirm | Makes a git worktree of an isolated project in `/workplace/<name>/.yena-worktrees/<worktree>`, on the branch of the same name (a new one unless it exists), with one of every nested repository in it, and prints its path |
| `project worktree list [<name>]` | safe | The worktrees with their branches |
| `project worktree remove <name> <worktree> [--force]` | confirm | Deletes the worktree's folder; the branch and its commits stay. Refuses uncommitted changes without `--force` |

### Changes

| Command | Assistant | What it does |
|---|---|---|
| `diff [<name>] [<path>]` | deny | Every uncommitted change of the isolated projects, or of one: tracked and new files, nested repositories, worktrees and stages (against what each started from), up to 60 lines a file (a `<path>` shows it whole). Only the user: it shows files the rules may close to the assistant |

## Code

| File in `src/` | What it holds |
|---|---|
| `index.ts` | The plugin: layout, state at load |
| `commands.ts`, `diff.ts` | The `project` command (one state change at a time), the `diff` command |
| `commands/` | Its help; the two nested commands; what they share |
| `state.ts`, `projects.ts` | Names and the state file; listing |
| `stage.ts`, `apply.ts` | Stages: made and removed; compared and applied |
| `worktree.ts` | Git worktrees |
| `scan.ts`, `copy.ts`, `packages.ts`, `repo.ts` | What is in a project's folder; copying it; the links to its packages; small git questions |
| `rules-store.ts` | The default project rules files |
| `git.ts` | The only place that spawns: `git` without a shell, `safe.directory` for that call only, credential variables removed, 120 s timeout |
| `public.ts` | The entry for other modules; pure |
| `deps/md.ts` | md's `hubDirFor` |

## Development

`npm test` in this directory (the tests need `git`).
