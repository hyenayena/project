import {constants} from 'node:fs';
import {copyFile, lstat, mkdir, readdir, readlink, symlink, utimes} from 'node:fs/promises';
import path from 'node:path';
import {isDir} from './repo.js';

/** A stage reads the project's git objects where they are instead of copying them, when the project keeps them itself. */
export async function sharesObjects(repo: string): Promise<boolean> {
	const objects = path.join(repo, '.git', 'objects');
	if (!(await isDir(path.join(repo, '.git'))) || !(await isDir(objects)) || /[\r\n"]/.test(objects)) return false;
	// quiet: no such file
	return (await lstat(path.join(objects, 'info', 'alternates')).catch(() => undefined)) === undefined;
}

const COPY_AT_ONCE = 16;

export async function copyTree(src: string, dst: string, skipped: ReadonlySet<string>): Promise<void> {
	const todo: Array<() => Promise<void>> = [];
	const gone = (error: NodeJS.ErrnoException): undefined => {
		if (error.code === 'ENOENT') return undefined;
		throw error;
	};
	const copy = async (from: string, to: string): Promise<void> => {
		const st = await lstat(from).catch(gone);
		if (!st) return;
		if (st.isDirectory()) {
			await mkdir(to, {mode: (st.mode & 0o777) | 0o700});
			for (const name of (await readdir(from).catch(gone)) ?? []) {
				const child = path.join(from, name);
				if (!skipped.has(child)) todo.push(() => copy(child, path.join(to, name)));
			}
		} else if (st.isSymbolicLink()) await symlink(await readlink(from), to);
		else if (st.isFile()) {
			await copyFile(from, to, constants.COPYFILE_EXCL).then(() => utimes(to, st.atime, st.mtime), gone);
		}
		// Sockets and pipes belong to a running program.
	};
	await copy(src, dst);
	while (todo.length > 0) {
		// The last ones first: the list stays short, as in a walk into the depth.
		await Promise.all(todo.splice(-COPY_AT_ONCE).map(run => run()));
	}
}
