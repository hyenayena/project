import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {createProjectCommand} from '../src/commands.js';
import {createDiffCommand, parsePatch} from '../src/diff.js';
import {STATE_FILE} from '../src/state.js';
import {context, git, noopLog, repo, sandbox} from './helpers.js';

const box = sandbox('worktree');
after(box.cleanup);
const {layout} = box;
const web = path.join(layout.workplace, 'web');
repo(web, {'a.txt': 'one\ntwo\n', '.gitignore': 'node_modules/\ninner/\n', 'pkg/b.txt': 'b\n'});
mkdirSync(path.join(web, 'node_modules', 'x'), {recursive: true});
repo(path.join(web, 'inner'), {'i.txt': 'i\n'});
mkdirSync(path.join(layout.workplace, 'plain'));
const project = createProjectCommand({layout, dataDir: box.dataDir, log: noopLog});
const diff = createDiffCommand({layout, stateFile: path.join(box.dataDir, STATE_FILE)});
const runs = async (command: typeof project, ...args: string[]): Promise<string> => {
	const {printed, ctx} = context();
	await command.run(args, ctx);
	return printed.join('\n');
};
const tree = path.join(web, '.yena-worktrees', 'fix');

describe('project worktree', () => {
	it('needs an isolated project and a repository', async () => {
		await assert.rejects(runs(project, 'worktree', 'add', 'web', 'fix'), /read-only; run "project isolate web"/);
		await runs(project, 'isolate', 'web', 'plain');
		await assert.rejects(runs(project, 'worktree', 'add', 'plain', 'fix'), /not a git repository of its own/);
		await assert.rejects(runs(project, 'worktree', 'add', 'web', '../x'), /Invalid worktree name/);
		await assert.rejects(runs(project, 'worktree', 'add', 'web', 'fix', '--from', '--all'), /No commit/);
		await assert.rejects(runs(project, 'worktree', 'add', 'web'), /Usage: project worktree/);
		assert.ok(!existsSync(tree));
	});

	it('adds one on a branch of its own, clean on both sides, with linked node_modules', async () => {
		const out = await runs(project, 'worktree', 'add', 'web', 'fix');
		assert.equal(out.split('\n')[0], tree);
		assert.match(out, /new branch fix; uncommitted changes of web are not in it. 1 node_modules folder linked/);
		assert.match(out, /1 nested repository of web left out/);
		assert.equal(readFileSync(path.join(tree, 'a.txt'), 'utf8'), 'one\ntwo\n');
		assert.ok(lstatSync(path.join(tree, 'node_modules')).isSymbolicLink());
		assert.ok(existsSync(path.join(tree, 'node_modules', 'x')));
		assert.equal(git(web, 'status', '--porcelain'), '');
		assert.equal(git(tree, 'status', '--porcelain'), '');
		assert.equal(git(tree, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'fix');
		assert.match(await runs(project, 'worktree', 'list'), /^web {2}fix {2}fix {2}/m);
		assert.match(await runs(project, 'list'), /isolated {2}worktrees fix/);
		await assert.rejects(runs(project, 'worktree', 'add', 'web', 'fix'), /already exists/);
	});

	it('keeps working when the workplace is another folder (the computer), also after a prune', () => {
		const moved = `${layout.workplace}-mac`;
		renameSync(layout.workplace, moved);
		try {
			git(path.join(moved, 'web'), 'worktree', 'prune', '--expire', 'now');
			assert.equal(git(path.join(moved, 'web', '.yena-worktrees', 'fix'), 'status', '--porcelain'), '');
			assert.match(git(path.join(moved, 'web'), 'worktree', 'list'), /web-mac\/web\/\.yena-worktrees\/fix|workplace-mac\/web\/\.yena-worktrees\/fix/);
		} finally {
			renameSync(moved, layout.workplace);
		}
	});

	it('a stage of the project leaves the worktrees out', async () => {
		const stage = await runs(project, 'stage', 'make', 'web');
		assert.ok(existsSync(path.join(stage, 'a.txt')));
		assert.ok(!existsSync(path.join(stage, '.yena-worktrees')));
	});

	it('diff shows changed and new files of the project, its nested repositories and its worktrees', async () => {
		assert.match(await runs(diff, 'web'), /No uncommitted changes in web/);
		writeFileSync(path.join(web, 'a.txt'), 'one\nTWO\n');
		writeFileSync(path.join(web, 'pkg', 'new \u001b[31mfile.txt'), 'n1\nn2\n');
		writeFileSync(path.join(web, 'inner', 'i.txt'), 'j\n');
		writeFileSync(path.join(tree, 'a.txt'), 'tree\n');
		const out = await runs(diff);
		assert.match(out, /^web$/m);
		assert.match(out, /a\.txt \+1 -1/);
		assert.match(out, /-two\n +\+TWO/);
		assert.match(out, /new +\+2 -0|new \+2 -0/);
		assert.ok(!out.includes('\u001b'), 'names and lines are cleaned');
		assert.match(out, /^web\/inner$/m);
		assert.match(out, /^web, worktree fix$/m);
		assert.match(out, /4 files changed \+5 -4/);
		const one = await runs(diff, 'web', 'inner/i.txt');
		assert.match(one, /1 file changed \+1 -1/);
		assert.match(await runs(diff, 'web', 'pkg'), /1 file changed \+2 -0/);
		assert.equal(diff.agent, 'deny');
		await assert.rejects(runs(diff, 'ghost'), /No project ghost/);
	});

	it('removes one only when nothing is lost; the branch stays', async () => {
		await assert.rejects(runs(project, 'worktree', 'remove', 'web', 'fix'), /uncommitted changes/);
		git(tree, 'commit', '-qam', 'work');
		assert.match(await runs(project, 'worktree', 'remove', 'web', 'fix'), /branch fix stays/);
		assert.ok(!existsSync(tree));
		assert.ok(existsSync(path.join(web, 'node_modules', 'x')), 'the linked folder is untouched');
		assert.match(git(web, 'log', '-1', '--format=%s', 'fix'), /work/);
		assert.doesNotMatch(await runs(project, 'worktree', 'add', 'web', 'fix'), /new branch/);
		assert.equal(readFileSync(path.join(tree, 'a.txt'), 'utf8'), 'tree\n');
		writeFileSync(path.join(tree, 'a.txt'), 'lost\n');
		await runs(project, 'worktree', 'rm', 'web', 'fix', '--force');
		assert.equal(await runs(project, 'worktree', 'list', 'web'), 'No worktrees');
		await assert.rejects(runs(project, 'worktree', 'remove', 'web', 'fix'), /No worktree fix/);
	});
});

describe('parsePatch', () => {
	it('reads renames, deletions, binary and empty files', () => {
		const files = parsePatch(
			[
				'diff --git a/old b/new', 'similarity index 100%', 'rename from old', 'rename to new',
				'diff --git a/gone b/gone', 'deleted file mode 100644', '--- a/gone', '+++ /dev/null', '@@ -1 +0,0 @@', '---x',
				'diff --git a/p.png b/p.png', 'index 1..2 100644', 'Binary files a/p.png and b/p.png differ',
				'diff --git a/e f b/e f', 'new file mode 100644', 'index 0..1', '',
			].join('\n'),
		);
		assert.deepEqual(files.map(f => [f.name, f.status, f.added, f.removed]), [['new', 'renamed', 0, 0], ['gone', 'deleted', 0, 1], ['p.png', 'binary', 0, 0], ['e f', 'new', 0, 0]]);
	});
});
