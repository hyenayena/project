import {copyFile, lstat, realpath, stat, utimes} from 'node:fs/promises';
import type {Git} from './git.js';

const ERR_MAX = 2000;

export const names = (out: Buffer): string[] => out.toString('utf8').split('\0').filter(n => n !== '');

export const clip = (s: string): string => {
	const t = s.trim();
	return t.length > ERR_MAX ? `${t.slice(0, ERR_MAX)}…` : t;
};

export const oneLine = (s: string): string => clip(s.split('\n').map(l => l.trim()).filter(Boolean).join(', '));

export async function isDir(p: string): Promise<boolean> {
	// quiet: no such folder
	const st = await lstat(p).catch(() => undefined);
	return st?.isDirectory() === true;
}

export async function head(git: Git, dir: string): Promise<string | null> {
	// quiet: a repository without commits has no HEAD
	const r = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => undefined);
	if (!r || r.code !== 0) return null;
	return r.stdout.toString('utf8').trim() || null;
}

export async function isTopLevel(git: Git, dir: string): Promise<boolean> {
	const r = await git(dir, ['rev-parse', '--show-toplevel']);
	const top = r.stdout.toString('utf8').trim();
	if (r.code !== 0 || top === '') return false;
	return (await realpath(top)) === (await realpath(dir));
}

export async function requireRepo(git: Git, dir: string, what: string): Promise<void> {
	if (!(await isTopLevel(git, dir))) throw new Error(`The ${what} ${dir} is not the top level of a git repository`);
}

const AT_ONCE = 8;

/** Runs the work for every item, a few at a time. */
export async function inParts<T>(items: readonly T[], work: (item: T, i: number) => Promise<void>): Promise<void> {
	for (let at = 0; at < items.length; at += AT_ONCE) await Promise.all(items.slice(at, at + AT_ONCE).map((item, i) => work(item, at + i)));
}

/**
 * A copy of a repository's index to work in. It keeps its time: git reads again every file changed at the index's time or
 * later, and with a newer time it would miss an edit made in the same moment.
 */
export async function copyIndex(from: string, to: string): Promise<void> {
	try {
		await copyFile(from, to);
		const st = await stat(from);
		await utimes(to, st.atime, st.mtime);
	} catch (error) {
		// quiet: a repository without an index yet
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}
