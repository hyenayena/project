import {appendFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {copyTree, sharesObjects} from './copy.js';
import type {Git} from './git.js';
import {linkPackages} from './packages.js';
import {WORKTREES_DIR} from './public.js';
import {clip, copyIndex, head, isDir, isTopLevel} from './repo.js';
import {excludeLine, ignoredWhole, literalExcludes, nestedRepos, owner, relTo, scanTree} from './scan.js';
import {isRelPath, type Layout, type NestedBase, type Session, stageDir, type StageRecord} from './state.js';

/** The state the stage starts from: the commit, or with uncommitted changes in it their tree, so only what is changed in the stage is applied. */
async function snapshot(git: Git, dir: string, base: string | null, inner: string[]): Promise<string | null> {
	if (!(await isDir(path.join(dir, '.git')))) return base;
	const spec = ['--', '.', ...literalExcludes(inner)];
	const status = await git(dir, ['status', '--porcelain', '--untracked-files=normal', ...spec]);
	if (status.code !== 0) throw new Error(`git status failed in ${dir}: ${clip(status.stderr)}`);
	if (status.stdout.length === 0) return base;
	const tmp = await mkdtemp(path.join(tmpdir(), 'yena-project-'));
	try {
		const index = path.join(tmp, 'index');
		await copyIndex(path.join(dir, '.git', 'index'), index);
		const env = {GIT_INDEX_FILE: index};
		const add = await git(dir, ['-c', 'advice.addEmbeddedRepo=false', 'add', '-A'], {env});
		if (add.code !== 0) throw new Error(`git add failed in ${dir}: ${clip(add.stderr)}`);
		const tree = await git(dir, ['write-tree'], {env});
		// A merge in progress has no tree: the stage's changes are then counted from the commit.
		if (tree.code !== 0) return base;
		const sha = tree.stdout.toString('utf8').trim();
		await git(dir, ['update-ref', 'refs/yena/stage-base', sha]);
		return sha;
	} finally {
		// quiet: a temporary folder; the result does not depend on it
		await rm(tmp, {recursive: true, force: true}).catch(() => {});
	}
}

export async function makeStage(p: {layout: Layout; session: Session; project: string; id: number; git: Git}): Promise<StageRecord> {
	const {git} = p;
	const src = path.join(p.layout.workplace, p.project);
	if (!(await isDir(src))) throw new Error(`${p.project} has no folder in ${p.layout.workplace}, so it cannot be staged`);
	const dst = stageDir(p.layout, p.project, p.session.id, p.id);
	await mkdir(p.layout.stage, {recursive: true});
	// quiet: nothing there, as it should be
	if (await lstat(dst).catch(() => undefined)) throw new Error(`${dst} already exists`);
	const base = await head(git, src);
	const scan = await scanTree(src);

	const repoPaths = await nestedRepos(git, src, scan);
	const nested: NestedBase[] = [];
	for (const rel of repoPaths) nested.push({path: rel, base: await head(git, path.join(src, rel))});
	const outerRepo = base !== null || (await isTopLevel(git, src));

	const disposable = await ignoredWhole(git, src, [...scan.nodeModules, ...scan.left], repoPaths, outerRepo);
	const links = scan.nodeModules.filter(rel => disposable.has(rel));
	const left = scan.left.filter(rel => disposable.has(rel) && (outerRepo || owner(rel, repoPaths) !== ''));
	// A folder yena may not read stays out of the stage; only an ignored one, so the stage's diff never reads it as deleted.
	for (const rel of scan.unreadable) {
		const own = owner(rel, repoPaths);
		if (own === '' && !outerRepo) continue;
		const ignored = await git(path.join(src, own), ['check-ignore', '-q', '--', relTo(own, rel)]);
		if (ignored.code !== 0) throw new Error(`Cannot read ${path.join(src, rel)}, which git does not ignore, so ${p.project} cannot be staged`);
	}
	if (![...repoPaths, ...links].every(isRelPath)) throw new Error(`${src} has a path that cannot be staged`);

	const linkAbs = new Set(links.map(rel => path.join(src, rel)));
	const skipped = new Set([path.join(src, WORKTREES_DIR), ...linkAbs, ...[...scan.unreadable, ...left].map(rel => path.join(src, rel))]);
	const shared: string[] = [];
	for (const rel of [...(outerRepo ? [''] : []), ...repoPaths]) if (await sharesObjects(path.join(src, rel))) shared.push(path.join(rel, '.git', 'objects'));
	for (const rel of shared) skipped.add(path.join(src, rel));
	try {
		await copyTree(src, dst, skipped);
		for (const rel of shared) {
			await mkdir(path.join(dst, rel, 'info'), {recursive: true});
			await writeFile(path.join(dst, rel, 'info', 'alternates'), `${path.join(src, rel)}\n`);
		}
	} catch (error) {
		// quiet: the error below tells
		await rm(dst, {recursive: true, force: true}).catch(() => {});
		throw new Error(`Cannot copy ${src} to ${dst}: ${(error as NodeJS.ErrnoException).code ?? 'copy failed'}`);
	}
	try {
		for (const rel of links) {
			await linkPackages({from: path.join(src, rel), to: path.join(dst, rel), root: src});
			const own = owner(rel, repoPaths);
			const gitDir = path.join(dst, own, '.git');
			if (!(await isDir(gitDir)) || rel.includes('\n') || rel.includes('\r')) continue;
			const info = path.join(gitDir, 'info');
			await mkdir(info, {recursive: true});
			const file = path.join(info, 'exclude');
			// quiet: no such file yet
			const old = await readFile(file, 'utf8').catch(() => '');
			await appendFile(file, `${old !== '' && !old.endsWith('\n') ? '\n' : ''}${excludeLine(relTo(own, rel))}`);
		}
		const from = outerRepo ? await snapshot(git, dst, base, repoPaths) : base;
		for (const n of nested) {
			const inner = repoPaths.filter(x => x.startsWith(`${n.path}/`)).map(x => relTo(n.path, x));
			n.base = await snapshot(git, path.join(dst, n.path), n.base, inner);
		}
		return {project: p.project, id: p.id, path: dst, base: from, nested, links};
	} catch (error) {
		// quiet: the error below tells
		await rm(dst, {recursive: true, force: true}).catch(() => {});
		throw error;
	}
}

export async function removeStage(layout: Layout, sessionId: string, stage: StageRecord): Promise<void> {
	const expected = stageDir(layout, stage.project, sessionId, stage.id);
	if (stage.path !== expected) throw new Error(`Refusing to remove ${stage.path}`);
	// quiet: removed already
	const st = await lstat(expected).catch(() => undefined);
	if (!st) return;
	if (!st.isDirectory()) throw new Error(`Refusing to remove ${expected}: not a folder`);
	await rm(expected, {recursive: true, force: true});
}
