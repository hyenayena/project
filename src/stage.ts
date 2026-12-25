import {constants} from 'node:fs';
import {appendFile, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import type {Git} from './git.js';
import {noopLog} from './log.js';
import {isRelPath, type Layout, MAX_LINKS, MAX_NESTED, type NestedBase, type Session, stageDir, type StageRecord} from './state.js';

const ERR_MAX = 2000;

const names = (out: Buffer): string[] => out.toString('utf8').split('\0').filter(n => n !== '');

const clip = (s: string): string => {
	const t = s.trim();
	return t.length > ERR_MAX ? `${t.slice(0, ERR_MAX)}…` : t;
};

const oneLine = (s: string): string => clip(s.split('\n').map(l => l.trim()).filter(Boolean).join(', '));

async function isDir(p: string): Promise<boolean> {
	const st = await lstat(p).catch(() => undefined);
	return st?.isDirectory() === true;
}

async function head(git: Git, dir: string): Promise<string | null> {
	const r = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => undefined);
	if (!r || r.code !== 0) return null;
	return r.stdout.toString('utf8').trim() || null;
}

async function isTopLevel(git: Git, dir: string): Promise<boolean> {
	const r = await git(dir, ['rev-parse', '--show-toplevel']);
	const top = r.stdout.toString('utf8').trim();
	if (r.code !== 0 || top === '') return false;
	return (await realpath(top)) === (await realpath(dir));
}

async function requireRepo(git: Git, dir: string, what: string): Promise<void> {
	if (!(await isTopLevel(git, dir))) throw new Error(`The ${what} ${dir} is not the top level of a git repository`);
}

/** Git worktrees of a project (worktree.ts); not a part of the project, so no scan or stage enters it. */
export const WORKTREES_DIR = '.yena-worktrees';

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

async function insideDir(root: string, rel: string): Promise<string> {
	if (!isRelPath(rel)) throw new Error(`Invalid path ${JSON.stringify(rel)} in ${root}`);
	let dir = root;
	for (const seg of rel.split('/')) {
		dir = path.join(dir, seg);
		if (!(await isDir(dir))) throw new Error(`${dir} is not a folder (or is a symlink)`);
	}
	return dir;
}

async function gitDirInside(git: Git, dir: string, root: string): Promise<void> {
	const r = await git(dir, ['rev-parse', '--absolute-git-dir']);
	const gitDir = r.stdout.toString('utf8').trim();
	if (r.code !== 0 || gitDir === '') throw new Error(`git rev-parse failed in ${dir}: ${clip(r.stderr)}`);
	const real = await realpath(gitDir);
	if (!real.startsWith((await realpath(root)) + path.sep)) throw new Error(`${dir} keeps its git data outside the stage`);
}

function owner(rel: string, repos: string[]): string {
	let best = '';
	for (const r of repos) if (rel.startsWith(`${r}/`) && r.length > best.length) best = r;
	return best;
}

const relTo = (repo: string, rel: string): string => (repo === '' ? rel : rel.slice(repo.length + 1));

const literalExcludes = (paths: string[]): string[] => paths.map(p => `:(exclude,literal)${p}`);

const excludeLine = (rel: string): string => `/${rel.replace(/[\\*?[\] ]/g, '\\$&')}\n`;

/** Which of the folders git ignores whole (none of their files tracked); outside a repository, all of them. */
async function ignoredWhole(git: Git, src: string, rels: string[], repos: string[], outerRepo: boolean): Promise<Set<string>> {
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

/** A stage reads the project's git objects where they are instead of copying them, when the project keeps them itself. */
async function sharesObjects(repo: string): Promise<boolean> {
	const objects = path.join(repo, '.git', 'objects');
	if (!(await isDir(path.join(repo, '.git'))) || !(await isDir(objects)) || /[\r\n"]/.test(objects)) return false;
	return (await lstat(path.join(objects, 'info', 'alternates')).catch(() => undefined)) === undefined;
}

const COPY_AT_ONCE = 16;

async function copyTree(src: string, dst: string, skipped: ReadonlySet<string>): Promise<void> {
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
		await copyFile(path.join(dir, '.git', 'index'), index).catch(() => {});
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
		await rm(tmp, {recursive: true, force: true}).catch(() => {});
	}
}

export async function makeStage(p: {layout: Layout; session: Session; project: string; id: number; git: Git; log?: Logger}): Promise<StageRecord> {
	const {git} = p;
	const log = p.log ?? noopLog;
	const src = path.join(p.layout.workplace, p.project);
	if (!(await isDir(src))) throw new Error(`${p.project} has no folder in ${p.layout.workplace}, so it cannot be staged`);
	const dst = stageDir(p.layout, p.project, p.session.id, p.id);
	await mkdir(p.layout.stage, {recursive: true});
	if (await lstat(dst).catch(() => undefined)) throw new Error(`${dst} already exists`);
	const base = await head(git, src);
	const scan = await scanTree(src);

	const nested: NestedBase[] = [];
	for (const rel of scan.repos) {
		const dir = path.join(src, rel);
		if (!(await isTopLevel(git, dir))) {
			log.debug('not a repository', {depth: rel.split('/').length});
			continue;
		}
		nested.push({path: rel, base: await head(git, dir)});
	}
	const repoPaths = nested.map(n => n.path);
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
		await rm(dst, {recursive: true, force: true}).catch(() => {});
		throw new Error(`Cannot copy ${src} to ${dst}: ${(error as NodeJS.ErrnoException).code ?? 'copy failed'}`);
	}
	try {
		for (const rel of links) {
			await symlink(path.join(src, rel), path.join(dst, rel), 'dir');
			const own = owner(rel, repoPaths);
			const gitDir = path.join(dst, own, '.git');
			if (!(await isDir(gitDir)) || rel.includes('\n') || rel.includes('\r')) continue;
			const info = path.join(gitDir, 'info');
			await mkdir(info, {recursive: true});
			const file = path.join(info, 'exclude');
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
		await rm(dst, {recursive: true, force: true}).catch(() => {});
		throw error;
	}
}

export type RepoResult = {
	repo: string;
	files: number;
	outcome: 'unchanged' | 'applied' | 'conflicts' | 'failed';
	detail?: string;
};

export type ApplyResult = {
	files: number;
	repos: RepoResult[];
	legacy: boolean;
	legacyNested: boolean;
};

/** `files`: every path the patch touches, both names of a renamed file; `before`: the blobs it starts from. */
type StagePatch = {patch: Buffer; files: string[]; before: string[]};

async function stagePatch(git: Git, dir: string, base: string | null, excludes: string[], tmp: string, name: string): Promise<StagePatch> {
	let from = base ?? (await head(git, dir));
	if (from === null) {
		const empty = await git(dir, ['hash-object', '-t', 'tree', '/dev/null']);
		from = empty.stdout.toString('utf8').trim();
	}
	const known = await git(dir, ['cat-file', '-e', `${from}^{tree}`]);
	if (known.code !== 0) throw new Error(`The stage ${dir} no longer has its base commit ${from.slice(0, 12)}`);

	const index = path.join(tmp, `index-${name}`);
	const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).stdout.toString('utf8').trim();
	await copyFile(path.join(gitDir, 'index'), index).catch(() => {});
	const env = {GIT_INDEX_FILE: index};
	const spec = ['--', '.', ...literalExcludes(excludes)];
	const add = await git(dir, ['-c', 'advice.addEmbeddedRepo=false', 'add', '-A'], {env});
	if (add.code !== 0) throw new Error(`git add failed in ${dir}: ${clip(add.stderr)}`);
	const diff = await git(
		dir,
		['diff', '--cached', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', from, ...spec],
		{env},
	);
	if (diff.code !== 0) throw new Error(`git diff failed in ${dir}: ${clip(diff.stderr)}`);
	if (diff.stdout.length === 0) return {patch: diff.stdout, files: [], before: []};
	const raw = await git(dir, ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-relative', from, ...spec], {env});
	if (raw.code !== 0) throw new Error(`git diff failed in ${dir}: ${clip(raw.stderr)}`);
	const files: string[] = [];
	const before: string[] = [];
	const parts = names(raw.stdout);
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const [mode, , sha] = (parts[i] as string).split(' ');
		files.push(parts[i + 1] as string);
		if (sha !== undefined && !/^0+$/.test(sha) && mode !== ':160000') before.push(sha);
	}
	return {patch: diff.stdout, files, before};
}

type Planned = {repo: string; base: string | null; inner: string[]; excludes: string[]; patch: Buffer; files: number; paths: string[]; before: string[]; dirty: string[]};

export async function applyStage(p: {layout: Layout; stage: StageRecord; git: Git}): Promise<ApplyResult> {
	const {git, stage} = p;
	const project = path.join(p.layout.workplace, stage.project);
	if (!(await isDir(project))) throw new Error(`${stage.project} has no folder in ${p.layout.workplace}`);
	if (!(await isDir(stage.path))) throw new Error(`The stage ${stage.path} is missing`);
	await requireRepo(git, project, 'project');
	await requireRepo(git, stage.path, 'stage');
	await gitDirInside(git, stage.path, stage.path);

	const legacy = stage.nested === undefined;
	const nested = [...(stage.nested ?? [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	let legacyNested = false;
	if (legacy) {
		legacyNested = await scanTree(stage.path).then(
			s => s.repos.length > 0,
			() => true,
		);
	} else {
		const scan = await scanTree(stage.path);
		const recorded = new Set(nested.map(n => n.path));
		const found = new Set(scan.repos);
		const missing = nested.filter(n => !found.has(n.path)).map(n => n.path);
		if (missing.length > 0) throw new Error(`Repositories recorded for stage ${stage.id} are missing from ${stage.path}: ${missing.join(', ')}`);
		const extra: string[] = [];
		for (const rel of scan.repos) if (!recorded.has(rel) && (await isTopLevel(git, path.join(stage.path, rel)))) extra.push(rel);
		if (extra.length > 0) {
			throw new Error(
				`${extra.join(', ')} in ${stage.path} were not in the project when the stage was made; remove them from the stage or copy them by hand`,
			);
		}
		for (const n of nested) {
			const dir = await insideDir(stage.path, n.path);
			await requireRepo(git, dir, 'stage repository');
			await gitDirInside(git, dir, stage.path);
		}
	}

	const repoPaths = nested.map(n => n.path);
	const links = stage.links ?? [];
	const plans: Planned[] = [{repo: '', base: stage.base}, ...nested.map(n => ({repo: n.path, base: n.base}))].map(r => {
		const inner = repoPaths.filter(x => r.repo === '' || x.startsWith(`${r.repo}/`)).filter(x => x !== r.repo);
		const owned = links.filter(l => owner(l, repoPaths) === r.repo);
		return {
			...r,
			inner: inner.map(x => relTo(r.repo, x)),
			excludes: [...inner, ...owned].map(x => relTo(r.repo, x)),
			patch: Buffer.alloc(0),
			files: 0,
			paths: [],
			before: [],
			dirty: [],
		};
	});

	const tmp = await mkdtemp(path.join(tmpdir(), 'yena-project-'));
	const targets = new Map<string, string>();
	try {
		for (const [i, plan] of plans.entries()) {
			const made = await stagePatch(git, path.join(stage.path, plan.repo), plan.base, plan.excludes, tmp, String(i));
			plan.patch = made.patch;
			plan.paths = made.files;
			plan.before = made.before;
			plan.files = (plan.patch.toString('latin1').match(/^diff --git /gm) ?? []).length;
		}
		const problems: string[] = [];
		for (const [i, plan] of plans.entries()) {
			if (plan.files === 0) continue;
			try {
				const target = plan.repo === '' ? project : await insideDir(project, plan.repo);
				await requireRepo(git, target, plan.repo === '' ? 'project' : 'project repository');
				const status = await git(target, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--', '.', ...literalExcludes(plan.inner)]);
				if (status.code !== 0) throw new Error(`git status failed in ${target}: ${clip(status.stderr)}`);
				const touched = new Set(plan.paths);
				const changed = names(status.stdout).map(l => ({state: l.slice(0, 2), file: l.slice(3)}));
				const unmerged = changed.filter(c => /U|AA|DD/.test(c.state)).map(c => c.file);
				if (unmerged.length > 0) throw new Error(`${target} has unresolved conflicts in ${shown(unmerged)}; resolve them before applying a stage`);
				plan.dirty = changed.map(c => c.file).filter(f => touched.has(f));
				await bringBlobs(git, path.join(stage.path, plan.repo), target, plan.before);
				if (plan.dirty.length > 0) {
					const lost = await wouldConflict(git, target, plan, path.join(tmp, `target-${i}`));
					if (lost.length > 0) throw new Error(`${target} has uncommitted changes that conflict with the stage in ${shown(lost)}; commit or stash them before applying it`);
				}
				targets.set(plan.repo, target);
			} catch (error) {
				problems.push((error as Error).message);
			}
		}
		if (problems.length === 1) throw new Error(problems[0]);
		if (problems.length > 1) throw new Error(`Stage ${stage.id} was not applied; nothing was changed:\n${problems.map(m => `  ${m}`).join('\n')}`);
	} finally {
		await rm(tmp, {recursive: true, force: true}).catch(() => {});
	}

	const repos: RepoResult[] = [];
	for (const plan of plans) {
		const target = targets.get(plan.repo);
		if (plan.files === 0 || target === undefined) {
			repos.push({repo: plan.repo, files: 0, outcome: 'unchanged'});
			continue;
		}
		repos.push({repo: plan.repo, files: plan.files, ...(await applyPatch(git, target, plan))});
	}
	return {files: repos.reduce((n, r) => n + r.files, 0), repos, legacy, legacyNested};
}

const shown = (files: string[]): string => `${files.slice(0, 10).join(', ')}${files.length > 10 ? ` and ${files.length - 10} more` : ''}`;

const LITERAL = {GIT_LITERAL_PATHSPECS: '1'};
const FROM_STDIN = ['--pathspec-from-file=-', '--pathspec-file-nul'];
const pathList = (files: string[]): Buffer => Buffer.from(files.join('\0'));

/** The patch's old versions the project does not have (the stage began with uncommitted changes): a three-way merge needs them. */
async function bringBlobs(git: Git, from: string, to: string, shas: string[]): Promise<void> {
	if (shas.length === 0) return;
	const have = await git(to, ['cat-file', '--batch-check'], {input: Buffer.from(`${shas.join('\n')}\n`)});
	for (const line of have.stdout.toString('utf8').split('\n')) {
		const sha = /^([0-9a-f]+) missing$/.exec(line)?.[1];
		if (sha === undefined) continue;
		const blob = await git(from, ['cat-file', 'blob', sha]);
		if (blob.code === 0) await git(to, ['hash-object', '-w', '--stdin'], {input: blob.stdout});
	}
}

const unmergedIn = async (git: Git, target: string, env: Record<string, string> = {}): Promise<string[]> => {
	const r = await git(target, ['diff', '--cached', '--name-only', '--diff-filter=U', '-z'], {env});
	return r.code === 0 ? names(r.stdout) : [];
};

/** Tries the patch in an index of its own; gives the files with uncommitted changes it would leave in conflict. */
async function wouldConflict(git: Git, target: string, plan: Planned, index: string): Promise<string[]> {
	const gitDir = (await git(target, ['rev-parse', '--absolute-git-dir'])).stdout.toString('utf8').trim();
	await copyFile(path.join(gitDir, 'index'), index).catch(() => {});
	const env = {GIT_INDEX_FILE: index};
	const add = await git(target, ['add', '-A', ...FROM_STDIN], {input: pathList(plan.dirty), env: {...env, ...LITERAL}});
	if (add.code !== 0) throw new Error(`git add failed in ${target}: ${clip(add.stderr)}`);
	const apply = await git(target, ['apply', '--3way', '--cached', '--whitespace=nowarn', '-'], {input: plan.patch, env});
	if (apply.code === 0) return [];
	const unmerged = await unmergedIn(git, target, env);
	if (unmerged.length === 0) return plan.dirty;
	const dirty = new Set(plan.dirty);
	return unmerged.filter(f => dirty.has(f));
}

async function applyPatch(git: Git, target: string, plan: Planned): Promise<Pick<RepoResult, 'outcome' | 'detail'>> {
	const unstage = async (files: string[]): Promise<void> => {
		if (files.length > 0) await git(target, ['reset', '--quiet', ...FROM_STDIN], {input: pathList(files), env: LITERAL});
	};
	try {
		// A three-way merge takes the project's side from the index, so the uncommitted versions go there for the time of it.
		if (plan.dirty.length > 0) await git(target, ['add', '-A', ...FROM_STDIN], {input: pathList(plan.dirty), env: LITERAL});
		const apply = await git(target, ['apply', '--3way', '--whitespace=nowarn', '-'], {input: plan.patch});
		if (apply.code !== 0) {
			const unmerged = await unmergedIn(git, target);
			await unstage(plan.paths.filter(f => !unmerged.includes(f)));
			if (unmerged.length > 0) return {outcome: 'conflicts', detail: unmerged.join(', ')};
			return {outcome: 'failed', detail: oneLine(apply.stderr)};
		}
		await unstage(plan.paths);
		return {outcome: 'applied'};
	} catch (error) {
		return {outcome: 'failed', detail: clip((error as Error).message)};
	}
}

export async function removeStage(layout: Layout, sessionId: string, stage: StageRecord): Promise<void> {
	const expected = stageDir(layout, stage.project, sessionId, stage.id);
	if (stage.path !== expected) throw new Error(`Refusing to remove ${stage.path}`);
	const st = await lstat(expected).catch(() => undefined);
	if (!st) return;
	if (!st.isDirectory()) throw new Error(`Refusing to remove ${expected}: not a folder`);
	await rm(expected, {recursive: true, force: true});
}
