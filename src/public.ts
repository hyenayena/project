import {readFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {hubDirFor} from './deps/md.js';

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const isProjectName = (v: unknown): v is string => typeof v === 'string' && NAME_RE.test(v) && v !== '.' && v !== '..';

export const STATE_VERSION = 1;
export const STATE_FILE = 'state.json';
const MODULE = 'project';
const DOCS = 'projects';

export const projectDataDirFor = (moduleDataDir: string): string => path.join(path.dirname(moduleDataDir), MODULE);

export const stateFileFor = (moduleDataDir: string): string => path.join(projectDataDirFor(moduleDataDir), STATE_FILE);

export const docsRootFor = (moduleDataDir: string): string => path.join(hubDirFor(moduleDataDir), DOCS);

export const RULES_DIR = 'rules';
export const RULES_EXT = '.yenarules';

export function rulesFileFor(moduleDataDir: string, name: string): string {
	if (!isProjectName(name)) throw new Error('Invalid project name');
	return path.join(projectDataDirFor(moduleDataDir), RULES_DIR, `${name}${RULES_EXT}`);
}

/** Git worktrees of a project; not a part of the project, so no scan or stage enters it. */
export const WORKTREES_DIR = '.yena-worktrees';
/** In a worktree's git data: the nested repositories it has worktrees of, a path a line. */
export const NESTED_FILE = 'yena-nested';

/** What work in a worktree may write: its folder, the docs, and of each repository commits on a branch, never hooks or the config. */
export function worktreeWrites(project: {dir: string; docs: string}, name: string): string[] {
	const dir = path.join(project.dir, WORKTREES_DIR, name);
	const gitData = (rel: string): string[] => {
		const repo = path.join(project.dir, rel, '.git');
		let admin: string;
		try {
			admin = path.resolve(dir, rel, /^gitdir: (.+)$/m.exec(readFileSync(path.join(dir, rel, '.git'), 'utf8'))?.[1] ?? '');
		} catch {
			// quiet: no worktree there, so nothing of its repository is open
			return [];
		}
		if (path.dirname(admin) !== path.join(repo, 'worktrees')) return [];
		return [...['objects', 'refs', 'logs'].map(d => path.join(repo, d)), admin];
	};
	let nested: string[] = [];
	try {
		nested = readFileSync(path.join(project.dir, '.git', 'worktrees', name, NESTED_FILE), 'utf8').split('\n').filter(l => l !== '' && path.posix.normalize(l) === l && !l.startsWith('/') && !l.startsWith('..'));
	} catch {
		// quiet: a worktree without nested repositories
	}
	return [dir, project.docs, ...['', ...nested].flatMap(gitData)];
}

export type ProjectAccess = {
	roots: string[];
	docs: string;
	managed: string[];
	writable: string[];
	stages?: Array<{path: string; project: string}>;
};

const isRoot = (v: unknown): v is string =>
	typeof v === 'string' && path.isAbsolute(v) && path.normalize(v) === v && v !== '/' && !v.includes('\0');
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const locked = (docs: string): ProjectAccess => ({roots: [], docs, managed: [docs], writable: []});

export function parseProjectAccess(text: string, docs: string): ProjectAccess {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return locked(docs);
	}
	if (!isRecord(raw) || raw.v !== STATE_VERSION || !isRoot(raw.workplace) || !isRoot(raw.stage)) return locked(docs);
	const {workplace, stage} = raw;
	const access: ProjectAccess = {roots: [workplace, stage], docs, managed: [workplace, stage, docs], writable: []};
	const session = raw.session ?? null;
	if (session === null) return access;
	if (!isRecord(session) || !Array.isArray(session.isolated) || !Array.isArray(session.stages)) return locked(docs);
	if (!session.isolated.every(isProjectName)) return locked(docs);
	const isolated = new Set(session.isolated as string[]);
	for (const name of isolated) access.writable.push(path.join(workplace, name), path.join(docs, name));
	const stages: Array<{path: string; project: string}> = [];
	for (const s of session.stages as unknown[]) {
		if (!isRecord(s) || !isProjectName(s.project) || typeof s.path !== 'string') return locked(docs);
		if (path.dirname(s.path) !== stage || !path.basename(s.path).startsWith(`${s.project}-stage-`)) return locked(docs);
		if (isolated.has(s.project)) access.writable.push(s.path);
		stages.push({path: s.path, project: s.project});
	}
	access.stages = stages;
	return access;
}

export type AccessReader = {
	dataDir: string;
	rulesFile(name: string): string | undefined;
	read(): Promise<ProjectAccess | undefined>;
	readSync(): ProjectAccess | undefined;
};

export function accessReader(moduleDataDir: string): AccessReader {
	const file = stateFileFor(moduleDataDir);
	const docs = docsRootFor(moduleDataDir);
	const onError = (error: unknown): ProjectAccess | undefined =>
		(error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : locked(docs);
	return {
		dataDir: projectDataDirFor(moduleDataDir),
		rulesFile: name => (isProjectName(name) ? rulesFileFor(moduleDataDir, name) : undefined),
		read: async () => {
			try {
				return parseProjectAccess(await readFile(file, 'utf8'), docs);
			} catch (error) {
				return onError(error);
			}
		},
		readSync: () => {
			try {
				return parseProjectAccess(readFileSync(file, 'utf8'), docs);
			} catch (error) {
				return onError(error);
			}
		},
	};
}

export function isolatedProjects(moduleDataDir: string): string[] {
	try {
		const raw = JSON.parse(readFileSync(stateFileFor(moduleDataDir), 'utf8')) as unknown;
		if (!isRecord(raw) || raw.v !== STATE_VERSION || !isRecord(raw.session)) return [];
		const list = raw.session.isolated;
		return Array.isArray(list) && list.every(isProjectName) ? [...list] : [];
	} catch {
		return [];
	}
}
