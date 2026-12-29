import {lstat, mkdir, readdir, readlink, stat, symlink} from 'node:fs/promises';
import path from 'node:path';

/**
 * A copy's own node_modules: a real folder whose entries are links to the project's packages. It takes next to no disk, and a
 * package manager that installs, cleans or updates there replaces links, never the project's files behind them, which
 * it does through a node_modules that is one link (`npm ci` empties it).
 * What a package manager notes for itself (.package-lock.json, .modules.yaml, .yarn-integrity) and tools' caches (.cache, .vite)
 * stay out: they tell of the project's folder, and the copy makes its own.
 */
export async function linkPackages(p: {from: string; to: string; root: string; relative?: boolean}): Promise<void> {
	const link = async (from: string, to: string): Promise<void> => {
		const own = await ownTarget(p.root, from, to);
		await symlink(own ?? (p.relative ? path.relative(path.dirname(to), from) : from), to);
	};
	const folder = async (from: string, to: string, top: boolean): Promise<void> => {
		await mkdir(to);
		const entries = (await readdir(from, {withFileTypes: true})).filter(e => !top || !e.name.startsWith('.') || e.name === '.bin');
		await Promise.all(
			entries.map(e => {
				const inner = top && e.isDirectory() && (e.name === '.bin' || e.name.startsWith('@'));
				return inner ? folder(path.join(from, e.name), path.join(to, e.name), false) : link(path.join(from, e.name), path.join(to, e.name));
			}),
		);
	};
	await folder(p.from, p.to, true);
}

/** A workspace package is a link from node_modules to a folder of the project: the copy then uses its own folder, not the project's. */
async function ownTarget(root: string, from: string, to: string): Promise<string | undefined> {
	if (!(await lstat(from)).isSymbolicLink()) return undefined;
	const text = await readlink(from);
	if (path.isAbsolute(text)) return undefined;
	const rel = path.relative(root, path.resolve(path.dirname(from), text));
	if (rel === '' || rel.startsWith('..') || rel.split(path.sep).includes('node_modules')) return undefined;
	// quiet: the copy has no such folder
	const there = await stat(path.resolve(path.dirname(to), text)).catch(() => undefined);
	return there === undefined ? undefined : text;
}
