import {readdir} from 'node:fs/promises';
import path from 'node:path';
import type {Git} from './git.js';
import {clip, isTopLevel, names} from './repo.js';
import {WORKTREES_DIR} from './public.js';
import {MAX_LINKS, MAX_NESTED} from './state.js';

/** What tools make again by themselves: left out of a stage where git ignores it. */
const CACHES = new Set(['.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.phpunit.cache']);
/** yena's own data in a checkout of yena: private, and written while yena runs. */
const OWN_DATA = new Set(['.yena', '.yenapi', '.hyena']);

export type TreeScan = {repos: string[]; nodeModules: string[]; unreadable: string[]; left: string[]};

const DENIED = new Set(['EACCES', 'EPERM']);
export type ScanLimits = {depth: number; folders: number; repos: number; nodeModules: number};

const SCAN_AT_ONCE = 64;
const SCAN_LIMITS: ScanLimits = {depth: 6, folders: 50_000, repos: MAX_NESTED, nodeModules: MAX_LINKS};

export async function scanTree(root: string, limits: ScanLimits = SCAN_LIMITS): Promise<TreeScan> {
	const repos: string[] = [];
	const nodeModules: string[] = [];
	const unreadable: string[] = [];
	const left: string[] = [];
	let level = [''];
	let visited = 0;
	for (let depth = 0; level.length > 0; depth++) {
		const next: string[] = [];
		for (let at = 0; at < level.length; at += SCAN_AT_ONCE) {
			const part = level.slice(at, at + SCAN_AT_ONCE);
			visited += part.length;
			if (visited > limits.folders) throw new Error(`${root} has too many folders to stage`);
			const read = await Promise.all(
				part.map(rel =>
					readdir(path.join(root, rel), {withFileTypes: true}).catch((error: NodeJS.ErrnoException) => {
						// A folder a running program removed meanwhile.
						if (rel !== '' && error.code === 'ENOENT') return [];
						if (rel !== '' && DENIED.has(error.code ?? '')) return undefined;
						throw new Error(`Cannot read ${path.join(root, rel)}: ${error.code ?? 'read failed'}`);
					}),
				),
			);
			for (const [i, entries] of read.entries()) {
				const rel = part[i] as string;
				if (!entries) {
					unreadable.push(rel);
					continue;
				}
				for (const e of entries) {
					const child = rel === '' ? e.name : `${rel}/${e.name}`;
					if (e.name === '.git') {
						if (rel !== '') repos.push(rel);
					} else if (e.isDirectory() && !(rel === '' && e.name === WORKTREES_DIR)) {
						if (e.name === 'node_modules') nodeModules.push(child);
						else if (CACHES.has(e.name) || (rel === '' && OWN_DATA.has(e.name))) left.push(child);
						else if (depth < limits.depth) next.push(child);
					}
				}
			}
			if (repos.length > limits.repos) throw new Error(`${root} has too many nested repositories to stage`);
			if (nodeModules.length > limits.nodeModules) throw new Error(`${root} has too many node_modules folders to stage`);
		}
		level = next;
	}
	return {repos: repos.sort(), nodeModules: nodeModules.sort(), unreadable: unreadable.sort(), left: left.sort()};
}

export function owner(rel: string, repos: string[]): string {
	let best = '';
	for (const r of repos) if (rel.startsWith(`${r}/`) && r.length > best.length) best = r;
	return best;
}

export const relTo = (repo: string, rel: string): string => (repo === '' ? rel : rel.slice(repo.length + 1));

export const literalExcludes = (paths: string[]): string[] => paths.map(p => `:(exclude,literal)${p}`);

export const excludeLine = (rel: string): string => `/${rel.replace(/[\\*?[\] ]/g, '\\$&')}\n`;

/** Which of the folders git ignores whole (none of their files tracked); outside a repository, all of them. */
export async function ignoredWhole(git: Git, src: string, rels: string[], repos: string[], outerRepo: boolean): Promise<Set<string>> {
	const out = new Set<string>();
	const byRepo = new Map<string, string[]>();
	for (const rel of rels) {
		const own = owner(rel, repos);
		if (own === '' && !outerRepo) out.add(rel);
		else byRepo.set(own, [...(byRepo.get(own) ?? []), rel]);
	}
	for (const [own, list] of byRepo) {
		const dir = path.join(src, own);
		const subs = list.map(rel => relTo(own, rel));
		const ignored = await git(dir, ['check-ignore', '-z', '--stdin'], {input: Buffer.from(subs.join('\0'))});
		if (ignored.code !== 0 && ignored.code !== 1) throw new Error(`git check-ignore failed in ${dir}: ${clip(ignored.stderr)}`);
		const hit = new Set(names(ignored.stdout));
		const tracked = await git(dir, ['ls-files', '-z', '--', ...subs.map(s => `:(literal)${s}`)]);
		if (tracked.code !== 0) throw new Error(`git ls-files failed in ${dir}: ${clip(tracked.stderr)}`);
		const files = names(tracked.stdout);
		for (const [i, sub] of subs.entries()) if (hit.has(sub) && !files.some(f => f === sub || f.startsWith(`${sub}/`))) out.add(list[i] as string);
	}
	return out;
}

/** The repositories inside a project's folder, those on top first. */
export async function nestedRepos(git: Git, root: string, scan: TreeScan): Promise<string[]> {
	const top = await Promise.all(scan.repos.map(rel => isTopLevel(git, path.join(root, rel))));
	return scan.repos.filter((_, i) => top[i]);
}
