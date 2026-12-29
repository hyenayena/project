import {appendFile, lstat, mkdir, readdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Git} from './git.js';
import {type Layout, isName} from './state.js';
import {linkPackages} from './packages.js';
import {NESTED_FILE, WORKTREES_DIR} from './public.js';
import {head} from './repo.js';
import {excludeLine, literalExcludes, nestedRepos, relTo, scanTree} from './scan.js';

/**
 * Git worktrees of a project for parallel work: `<project>/.yena-worktrees/<name>`, each on a branch of its own.
 * Nothing is recorded in the state file: git and the folder are the record, so they outlive the work session.
 * The links between a worktree and its repository are written relative, so git works in it on the computer too,
 * where the workplace is another folder.
 */

const ERR_MAX = 1000;
const clip = (s: string): string => s.trim().slice(0, ERR_MAX);
// A repository's own hooks and file watcher never run from here: the assistant can write them, and this is outside its sandbox.
const QUIET = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

export type Worktree = {name: string; path: string; branch?: string};

export const worktreesDir = (layout: Layout, project: string): string => path.join(layout.workplace, project, WORKTREES_DIR);

const kindOf = async (p: string): Promise<'dir' | 'file' | 'other' | undefined> => {
	// quiet: nothing there
	const st = await lstat(p).catch(() => undefined);
	return st === undefined ? undefined : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
};

async function run(git: Git, cwd: string, args: string[]): Promise<string> {
	const r = await git(cwd, [...QUIET, ...args]);
	if (r.code !== 0) throw new Error(`git ${args.slice(0, 2).join(' ')} failed: ${clip(r.stderr)}`);
	return r.stdout.toString('utf8');
}

async function branchOf(git: Git, dir: string): Promise<string | undefined> {
	// quiet: a detached HEAD has no branch
	const r = await git(dir, [...QUIET, 'symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined);
	return r?.code === 0 ? r.stdout.toString('utf8').trim() : undefined;
}

export async function listWorktrees(git: Git, layout: Layout, project: string): Promise<Worktree[]> {
	const root = worktreesDir(layout, project);
	if ((await kindOf(root)) !== 'dir') return [];
	const out: Worktree[] = [];
	for (const e of (await readdir(root, {withFileTypes: true})).sort((a, b) => (a.name < b.name ? -1 : 1))) {
		const dir = path.join(root, e.name);
		if (!e.isDirectory() || !isName(e.name) || (await kindOf(path.join(dir, '.git'))) !== 'file') continue;
		const branch = await branchOf(git, dir);
		out.push({name: e.name, path: dir, ...(branch !== undefined && {branch})});
	}
	return out;
}

async function excludeFrom(repo: string, lines: string[]): Promise<void> {
	const info = path.join(repo, '.git', 'info');
	await mkdir(info, {recursive: true});
	const file = path.join(info, 'exclude');
	// quiet: no such file yet
	const old = await readFile(file, 'utf8').catch(() => '');
	const have = new Set(old.split(/\r?\n/));
	const fresh = lines.filter(l => !have.has(l));
	if (fresh.length > 0) await appendFile(file, `${old !== '' && !old.endsWith('\n') ? '\n' : ''}${fresh.join('\n')}\n`);
}

async function linkModules(git: Git, repo: string, dir: string): Promise<number> {
	const scan = await scanTree(repo);
	const links: string[] = [];
	for (const rel of scan.nodeModules) {
		if (scan.repos.some(r => rel.startsWith(`${r}/`)) || /[\r\n]/.test(rel)) continue;
		if ((await git(repo, [...QUIET, 'check-ignore', '-q', '--', rel])).code !== 0) continue;
		if ((await kindOf(path.dirname(path.join(dir, rel)))) !== 'dir' || (await kindOf(path.join(dir, rel))) !== undefined) continue;
		await linkPackages({from: path.join(repo, rel), to: path.join(dir, rel), root: repo, relative: true});
		links.push(excludeLine(rel).trimEnd());
	}
	if (links.length > 0) await excludeFrom(repo, links);
	return links.length;
}

// Set on a branch made with its worktree: only such a branch may go with it.
const MARK = 'yenaworktree';

type Tree = {repo: string; dir: string; created: boolean};

/** One git worktree, its links relative. Undone by `undo`. */
async function addOne(git: Git, repo: string, dir: string, name: string, from: string | undefined, label: string): Promise<Tree> {
	const exists = await hasBranch(git, repo, name);
	if (exists && from !== undefined) throw new Error(`The branch ${name} already exists; leave out --from to work on it, or pick another name`);
	let start = 'HEAD';
	if (!exists) {
		const r = await git(repo, [...QUIET, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${from ?? 'HEAD'}^{commit}`]);
		if (r.code !== 0) throw new Error(from === undefined ? `${label} has no commits yet` : `No commit ${from.slice(0, 100)} in ${label}`);
		start = r.stdout.toString('utf8').trim();
	}
	await run(git, repo, ['worktree', 'add', '--lock', '--reason', 'yena', ...(exists ? [dir, name] : ['--no-track', '-b', name, dir, start])]);
	const admin = await adminOf(dir);
	if (path.dirname(admin) !== path.join(repo, '.git', 'worktrees')) throw new Error(`git put the worktree's data in an unexpected place: ${admin}`);
	await writeFile(path.join(dir, '.git'), `gitdir: ${path.relative(dir, admin)}\n`);
	await writeFile(path.join(admin, 'gitdir'), `${path.relative(admin, path.join(dir, '.git'))}\n`);
	if (!exists) await run(git, repo, ['config', `branch.${name}.${MARK}`, 'true']);
	return {repo, dir, created: !exists};
}

const hasBranch = async (git: Git, repo: string, name: string): Promise<boolean> =>
	(await git(repo, [...QUIET, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`])).code === 0;

const adminOf = async (dir: string): Promise<string> => path.resolve(dir, /^gitdir: (.+)$/m.exec(await readFile(path.join(dir, '.git'), 'utf8'))?.[1] ?? '');

// The second --force is for the lock.
const dropTree = (git: Git, repo: string, dir: string): Promise<string> => run(git, repo, ['worktree', 'remove', '--force', '--force', dir]);

export type Added = Worktree & {created: boolean; links: number; nested: string[]; left: string[]};

/**
 * The project's worktree, and in it one of every nested repository (yena's modules), each on a branch of the same name.
 * `left`: nested repositories git makes no worktree of (a submodule, one without commits).
 */
export async function addWorktree(p: {git: Git; layout: Layout; project: string; name: string; from?: string; nested?: boolean}): Promise<Added> {
	const {git, layout, project, name} = p;
	const repo = path.join(layout.workplace, project);
	if ((await kindOf(path.join(repo, '.git'))) !== 'dir') throw new Error(`${repo} is not a git repository of its own, so it has no worktrees; use "project stage make ${project}"`);
	const dir = path.join(worktreesDir(layout, project), name);
	if ((await kindOf(dir)) !== undefined) throw new Error(`${dir} already exists`);
	const root = await kindOf(worktreesDir(layout, project));
	if (root !== undefined && root !== 'dir') throw new Error(`${worktreesDir(layout, project)} is not a folder`);
	if ((await git(repo, ['check-ref-format', '--branch', name])).code !== 0) throw new Error(`${name} cannot be a branch name`);
	const inner = await nestedRepos(git, repo, await scanTree(repo));
	await excludeFrom(repo, [`/${WORKTREES_DIR}/`]);
	await mkdir(worktreesDir(layout, project), {recursive: true});

	const trees: Tree[] = [];
	const nested: string[] = [];
	const left: string[] = p.nested === false ? inner : [];
	try {
		trees.push(await addOne(git, repo, dir, name, p.from, project));
		// Sorted, so a repository comes before those inside it.
		for (const rel of p.nested === false ? [] : inner) {
			const own = path.join(repo, rel);
			if ((await kindOf(path.join(own, '.git'))) !== 'dir' || (await head(git, own)) === null) {
				left.push(rel);
				continue;
			}
			trees.push(await addOne(git, own, path.join(dir, rel), name, undefined, `${project}/${rel}`));
			nested.push(rel);
		}
		if (nested.length > 0) await writeFile(path.join(await adminOf(dir), NESTED_FILE), `${nested.join('\n')}\n`);
		let links = 0;
		for (const t of trees) links += await linkModules(git, t.repo, t.dir);
		return {name, path: dir, branch: name, created: trees[0]!.created, links, nested, left};
	} catch (error) {
		for (const t of trees.reverse()) {
			// quiet: the error above tells; what stays shows in "project worktree list"
			await dropTree(git, t.repo, t.dir).catch(() => {});
			if (t.created) await git(t.repo, [...QUIET, 'branch', '-D', '--', name]);
		}
		throw error;
	}
}

export type Removed = Worktree & {kept: string[]};

/** Deletes the folder. The project's branch stays; a nested repository's too when it has commits of its own (`kept`). */
export async function removeWorktree(p: {git: Git; layout: Layout; project: string; name: string; force: boolean}): Promise<Removed> {
	const {git, layout, project, name} = p;
	const tree = (await listWorktrees(git, layout, project)).find(t => t.name === name);
	if (!tree) throw new Error(`No worktree ${name} of ${project}. Run "project worktree list"`);
	const repo = path.join(layout.workplace, project);
	const inner = (await scanTree(tree.path)).repos;
	const lost: string[] = [];
	const own: string[] = [];
	for (const rel of ['', ...inner]) {
		const dir = path.join(tree.path, rel);
		const mine = rel === '' || ((await kindOf(path.join(dir, '.git'))) === 'file' && path.dirname(await adminOf(dir)) === path.join(repo, rel, '.git', 'worktrees'));
		if (!mine) {
			lost.push(`${dir} is a repository of its own`);
			continue;
		}
		own.push(rel);
		if (p.force) continue;
		const below = inner.filter(x => rel === '' || x.startsWith(`${rel}/`)).map(x => relTo(rel, x));
		const status = await run(git, dir, ['status', '--porcelain', '--untracked-files=all', '--', '.', ...literalExcludes(below)]);
		if (status !== '') lost.push(`${dir} has uncommitted changes`);
		else if ((await branchOf(git, dir)) === undefined) lost.push(`${dir} is on no branch, so its commits would be lost`);
	}
	if (!p.force && lost.length > 0) throw new Error(`${lost.join('\n')}\nCommit them (or make a branch), or add --force to throw them away`);
	const kept: string[] = [];
	for (const rel of own.reverse()) {
		await dropTree(git, path.join(repo, rel), path.join(tree.path, rel));
		if (rel === '' || !(await hasBranch(git, path.join(repo, rel), name))) continue;
		const made = (await git(path.join(repo, rel), [...QUIET, 'config', '--get', `branch.${name}.${MARK}`])).code === 0;
		// Only a branch whose commits another one has goes.
		const others = await run(git, path.join(repo, rel), ['for-each-ref', '--contains', `refs/heads/${name}`, '--format=%(refname)', 'refs/heads', 'refs/remotes']);
		if (made && others.split('\n').some(r => r !== '' && r !== `refs/heads/${name}`)) await run(git, path.join(repo, rel), ['branch', '-D', '--', name]);
		else kept.push(rel);
	}
	return {...tree, kept: kept.reverse()};
}
