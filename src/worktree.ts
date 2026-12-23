import {appendFile, lstat, mkdir, readdir, readFile, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Git} from './git.js';
import {type Layout, isName} from './state.js';
import {scanTree, WORKTREES_DIR} from './stage.js';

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
	const st = await lstat(p).catch(() => undefined);
	return st === undefined ? undefined : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
};

async function run(git: Git, cwd: string, args: string[]): Promise<string> {
	const r = await git(cwd, [...QUIET, ...args]);
	if (r.code !== 0) throw new Error(`git ${args.slice(0, 2).join(' ')} failed: ${clip(r.stderr)}`);
	return r.stdout.toString('utf8');
}

async function branchOf(git: Git, dir: string): Promise<string | undefined> {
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
	const old = await readFile(file, 'utf8').catch(() => '');
	const have = new Set(old.split(/\r?\n/));
	const fresh = lines.filter(l => !have.has(l));
	if (fresh.length > 0) await appendFile(file, `${old !== '' && !old.endsWith('\n') ? '\n' : ''}${fresh.join('\n')}\n`);
}

async function linkModules(git: Git, repo: string, dir: string): Promise<number> {
	const scan = await scanTree(repo);
	const nested = scan.repos;
	const links: string[] = [];
	for (const rel of scan.nodeModules) {
		if (nested.some(r => rel.startsWith(`${r}/`)) || /[\r\n]/.test(rel)) continue;
		if ((await git(repo, [...QUIET, 'check-ignore', '-q', '--', rel])).code !== 0) continue;
		if ((await kindOf(path.dirname(path.join(dir, rel)))) !== 'dir' || (await kindOf(path.join(dir, rel))) !== undefined) continue;
		const target = path.join(repo, rel);
		await symlink(path.relative(path.dirname(path.join(dir, rel)), target), path.join(dir, rel), 'dir');
		links.push(`/${rel.replace(/[\\*?[\] ]/g, '\\$&')}`);
	}
	if (links.length > 0) await excludeFrom(repo, links);
	return links.length;
}

export type Added = Worktree & {created: boolean; links: number; nested: number};

export async function addWorktree(p: {git: Git; layout: Layout; project: string; name: string; from?: string}): Promise<Added> {
	const {git, layout, project, name} = p;
	const repo = path.join(layout.workplace, project);
	if ((await kindOf(path.join(repo, '.git'))) !== 'dir') throw new Error(`${repo} is not a git repository of its own, so it has no worktrees; use "project stage make ${project}"`);
	const dir = path.join(worktreesDir(layout, project), name);
	if ((await kindOf(dir)) !== undefined) throw new Error(`${dir} already exists`);
	const root = await kindOf(worktreesDir(layout, project));
	if (root !== undefined && root !== 'dir') throw new Error(`${worktreesDir(layout, project)} is not a folder`);
	if ((await git(repo, ['check-ref-format', '--branch', name])).code !== 0) throw new Error(`${name} cannot be a branch name`);
	const exists = (await git(repo, [...QUIET, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`])).code === 0;
	if (exists && p.from !== undefined) throw new Error(`The branch ${name} already exists; leave out --from to work on it, or pick another name`);
	let start = 'HEAD';
	if (!exists) {
		const from = p.from ?? 'HEAD';
		const r = await git(repo, [...QUIET, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${from}^{commit}`]);
		if (r.code !== 0) throw new Error(p.from === undefined ? `${project} has no commits yet` : `No commit ${from.slice(0, 100)} in ${project}`);
		start = r.stdout.toString('utf8').trim();
	}
	await excludeFrom(repo, [`/${WORKTREES_DIR}/`]);
	await mkdir(worktreesDir(layout, project), {recursive: true});
	await run(git, repo, ['worktree', 'add', '--lock', '--reason', 'yena', ...(exists ? [dir, name] : ['--no-track', '-b', name, dir, start])]);
	const admin = path.resolve(dir, /^gitdir: (.+)$/m.exec(await readFile(path.join(dir, '.git'), 'utf8'))?.[1] ?? '');
	if (path.dirname(admin) !== path.join(repo, '.git', 'worktrees')) throw new Error(`git put the worktree's data in an unexpected place: ${admin}`);
	await writeFile(path.join(dir, '.git'), `gitdir: ${path.relative(dir, admin)}\n`);
	await writeFile(path.join(admin, 'gitdir'), `${path.relative(admin, path.join(dir, '.git'))}\n`);
	const links = await linkModules(git, repo, dir);
	const nested = (await scanTree(repo)).repos.length;
	return {name, path: dir, branch: name, created: !exists, links, nested};
}

export async function removeWorktree(p: {git: Git; layout: Layout; project: string; name: string; force: boolean}): Promise<Worktree> {
	const {git, layout, project, name} = p;
	const tree = (await listWorktrees(git, layout, project)).find(t => t.name === name);
	if (!tree) throw new Error(`No worktree ${name} of ${project}. Run "project worktree list"`);
	const repo = path.join(layout.workplace, project);
	if (!p.force) {
		const status = await run(git, tree.path, ['status', '--porcelain', '--untracked-files=all']);
		if (status !== '') throw new Error(`${tree.path} has uncommitted changes; commit them, or add --force to throw them away`);
		if (tree.branch === undefined) throw new Error(`${tree.path} is on no branch, so its commits would be lost; make a branch there, or add --force`);
	}
	// The second --force is for the lock; what would be lost was checked above.
	await run(git, repo, ['worktree', 'remove', '--force', '--force', tree.path]);
	return tree;
}
