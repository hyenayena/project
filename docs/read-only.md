# How the read-only rule is enforced

The state file, the public entry, the project rules files and the risks. Back to the [README](../README.md).

## Who does what

1. This module writes its state to `<YENA_DATA>/project/state.json`, atomically, also at load so the paths are known before any command.
2. The claude module loads this one as an optional dependency and asks its public entry on every file access.
3. claude allows Edit/Write under the workplace, the stage dir and the hub's `projects/` folder only inside the isolated projects' folders, docs folders and stages. See the claude module's docs, "Projects".

An invalid state file locks every project there and makes this module's commands refuse to run until it is fixed or deleted.

## The public entry

Other modules never read the state file themselves. `src/public.ts` is the one reader of the format:

| Export | What it gives |
|---|---|
| `accessReader(dataDir)` | `read`/`readSync` return roots, docs and writable folders (`ProjectAccess`, with `stages`); `rulesFile(name)` |
| `isolatedProjects` | The isolated projects |
| `docsRootFor`, `stateFileFor`, `rulesFileFor` | Paths |
| `isProjectName` | Checks a name |

## The state file

```json
{
	"v": 1,
	"workplace": "/workplace",
	"stage": "/stage",
	"md": "/data/md/projects",
	"session": {
		"id": "3f9a1c2e",
		"startedAt": "2026-10-23T00:00:00.000Z",
		"isolated": ["web"],
		"nextStage": 2,
		"stages": [{"project": "web", "id": 1, "path": "/stage/web-stage-3f9a1c2e-1", "base": "<sha or null>", "nested": [{"path": "modules/x", "base": "<sha or null>"}], "links": ["node_modules"]}]
	}
}
```

- `session` is `null` outside a work session.
- `nested` and `links` (relative paths, checked on load) are always written; a record without them predates nested support. `src/public.ts` ignores both.

## Project rules files

Each workplace project (and so its stages) has a rules file `<YENA_DATA>/project/rules/<name>.yenarules` (folder mode 0700; files 0600).

- **Default file:** the plugin start, `project new` and `project isolate` write it (`src/rules-store.ts`, `DEFAULT_RULES`) for every workplace project that has none. The write is atomic, a symlink is refused and an existing file is never overwritten. Docs-only projects get none.
- **Who reads it:** claude reads the files, this module never does. The public entry gives the path (`rulesFileFor`; the access reader's `rulesFile(name)`).
- **Who changes it:** only you, by hand. The model cannot read or write the folder (it is outside the roots and deny write).
- **Format:** in the claude module's architecture notes (`rules-files.md`).

## Residual risks

- **Edit and Write** are confined by the claude module's policy hook; **Bash** by its sandbox (bubblewrap, claude's `src/chat/sandbox.ts`), which denies writes to every folder that is not isolated and follows isolation changes before each command.
- **On an image without bubblewrap** Bash can write anywhere (the chat warns); the claude module then only refuses Bash commands that name this module's data dir.
- **Symlinked project folders** are not listed: the write check resolves symlinks, so they could never be written.
