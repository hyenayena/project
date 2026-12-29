import {createHash} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Git} from './git.js';
import {clip, copyIndex, head, inParts, isDir, isTopLevel, names, oneLine, requireRepo} from './repo.js';
import {literalExcludes, nestedRepos, owner, relTo, scanTree} from './scan.js';
import {isRelPath, type Layout, type NestedBase, type StageRecord} from './state.js';

const byPath = (stage: StageRecord): NestedBase[] => [...(stage.nested ?? [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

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
	/** What the stage changed, as one hash. */
	digest: string;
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
	await copyIndex(path.join(gitDir, 'index'), index);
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

type StagePlan = {plans: Planned[]; digest: string};

/** What the stage changed since it was made, in each of its repositories; only reads the stage. */
async function planStage(git: Git, stage: StageRecord, tmp: string): Promise<StagePlan> {
	const nested = byPath(stage);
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

	await inParts(plans, async (plan, i) => {
		const made = await stagePatch(git, path.join(stage.path, plan.repo), plan.base, plan.excludes, tmp, String(i));
		plan.patch = made.patch;
		plan.paths = made.files;
		plan.before = made.before;
		plan.files = (plan.patch.toString('latin1').match(/^diff --git /gm) ?? []).length;
	});
	const hash = createHash('sha256');
	for (const plan of plans) if (plan.files > 0) hash.update(`${plan.repo}\0${plan.patch.length}\0`).update(plan.patch);
	return {plans, digest: hash.digest('hex')};
}

export type StageState = {kind: 'gone' | 'unchanged' | 'applied'} | {kind: 'pending'; files: number} | {kind: 'unknown'; reason: string};

/** Repositories a stage lost, and those it got after it was made. */
async function repoChanges(git: Git, stage: StageRecord): Promise<{missing: string[]; extra: string[]}> {
	const recorded = new Set((stage.nested ?? []).map(n => n.path));
	const scan = await scanTree(stage.path);
	const found = new Set(scan.repos);
	return {missing: [...recorded].filter(rel => !found.has(rel)), extra: (await nestedRepos(git, stage.path, scan)).filter(rel => !recorded.has(rel))};
}

/** Whether deleting a stage would lose anything: its changes that never reached the project whole. */
export async function stageState(git: Git, stage: StageRecord): Promise<StageState> {
	if (!(await isDir(stage.path))) return {kind: 'gone'};
	const tmp = await mkdtemp(path.join(tmpdir(), 'yena-project-'));
	try {
		const {extra} = await repoChanges(git, stage);
		if (extra.length > 0) return {kind: 'unknown', reason: `it has new repositories: ${extra.join(', ')}`};
		const {plans, digest} = await planStage(git, stage, tmp);
		const files = plans.reduce((n, p) => n + p.files, 0);
		return files === 0 ? {kind: 'unchanged'} : digest === stage.applied ? {kind: 'applied'} : {kind: 'pending', files};
	} catch (error) {
		// quiet: the caller shows the reason
		return {kind: 'unknown', reason: oneLine((error as Error).message)};
	} finally {
		// quiet: a temporary folder; the result does not depend on it
		await rm(tmp, {recursive: true, force: true}).catch(() => {});
	}
}

export async function applyStage(p: {layout: Layout; stage: StageRecord; git: Git}): Promise<ApplyResult> {
	const {git, stage} = p;
	const project = path.join(p.layout.workplace, stage.project);
	if (!(await isDir(project))) throw new Error(`${stage.project} has no folder in ${p.layout.workplace}`);
	if (!(await isDir(stage.path))) throw new Error(`The stage ${stage.path} is missing`);
	await requireRepo(git, project, 'project');
	await requireRepo(git, stage.path, 'stage');
	await gitDirInside(git, stage.path, stage.path);

	const legacy = stage.nested === undefined;
	const nested = byPath(stage);
	let legacyNested = false;
	if (legacy) {
		legacyNested = await scanTree(stage.path).then(
			s => s.repos.length > 0,
			() => true,
		);
	} else {
		const {missing, extra} = await repoChanges(git, stage);
		if (missing.length > 0) throw new Error(`Repositories recorded for stage ${stage.id} are missing from ${stage.path}: ${missing.join(', ')}`);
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

	const tmp = await mkdtemp(path.join(tmpdir(), 'yena-project-'));
	const targets = new Map<string, string>();
	let planned: StagePlan;
	try {
		planned = await planStage(git, stage, tmp);
		const {plans} = planned;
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
		// quiet: a temporary folder; the result does not depend on it
		await rm(tmp, {recursive: true, force: true}).catch(() => {});
	}

	const repos: RepoResult[] = [];
	for (const plan of planned.plans) {
		const target = targets.get(plan.repo);
		if (plan.files === 0 || target === undefined) {
			repos.push({repo: plan.repo, files: 0, outcome: 'unchanged'});
			continue;
		}
		repos.push({repo: plan.repo, files: plan.files, ...(await applyPatch(git, target, plan))});
	}
	return {files: repos.reduce((n, r) => n + r.files, 0), repos, legacy, legacyNested, digest: planned.digest};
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
	await copyIndex(path.join(gitDir, 'index'), index);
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
