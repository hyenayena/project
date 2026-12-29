import {lstat, open} from 'node:fs/promises';
import path from 'node:path';
import type {Command, StyledBlock} from '../../../src/api.js';
import {commandError, line, printStyled, sanitizeBlock, span} from './deps/core.js';
import {type Git, runGit} from './git.js';
import {findProject} from './projects.js';
import {scanTree} from './scan.js';
import {checkName, type Layout, readState, type StageRecord} from './state.js';
import {listWorktrees} from './worktree.js';

/** Every uncommitted change of the projects being worked on, as Claude Code's /diff: tracked and new files, nested repositories and worktrees too. */

export type FileDiff = {name: string; status: 'changed' | 'new' | 'deleted' | 'renamed' | 'binary'; from?: string; added: number; removed: number; lines: string[]};

const FILE_LINES = 60;
const ONE_FILE_LINES = 850;
const TOTAL_LINES = 850;
const UNTRACKED_MAX = 200;
const READ_MAX = 512 * 1024;
const WIDTH = 1000;
const QUIET = ['-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false'];

const unquote = (s: string): string => s.replace(/\t$/, '');
const side = (s: string, prefix: string): string => (s.startsWith(prefix) ? s.slice(prefix.length) : s);

/** One entry per file of a `git diff` patch made with the a/ and b/ prefixes. */
export function parsePatch(patch: string): FileDiff[] {
	return patch
		.split(/^(?=diff --git )/m)
		.filter(p => p.startsWith('diff --git '))
		.map(part => {
			const all = part.replace(/\n$/, '').split('\n');
			const at = all.findIndex(l => l.startsWith('@@'));
			const head = at < 0 ? all : all.slice(0, at);
			const lines = at < 0 ? [] : all.slice(at);
			const value = (start: string): string | undefined => {
				const l = head.find(x => x.startsWith(start));
				return l === undefined ? undefined : unquote(l.slice(start.length));
			};
			const to = value('+++ ');
			const old = value('--- ');
			const renamed = value('rename to ');
			const title = head[0]!.slice('diff --git '.length);
			// Without ---/+++ lines (an empty or a binary file, a mode change) both halves of the title name the same file.
			const half = side(title.slice(0, (title.length - 1) / 2), 'a/');
			const name = renamed ?? (to !== undefined && to !== '/dev/null' ? side(to, 'b/') : old !== undefined && old !== '/dev/null' ? side(old, 'a/') : half);
			const from = value('rename from ');
			const status = head.some(l => l.startsWith('Binary files ')) ? 'binary' : head.some(l => l.startsWith('new file mode')) ? 'new' : head.some(l => l.startsWith('deleted file mode')) ? 'deleted' : renamed !== undefined ? 'renamed' : 'changed';
			return {
				name,
				status,
				...(from !== undefined && {from}),
				added: lines.filter(l => l.startsWith('+')).length,
				removed: lines.filter(l => l.startsWith('-')).length,
				lines,
			};
		});
}

async function newFile(dir: string, name: string): Promise<FileDiff> {
	const blank: FileDiff = {name, status: 'new', added: 0, removed: 0, lines: []};
	const file = path.join(dir, name);
	// quiet: the file is gone: shown without lines
	const st = await lstat(file).catch(() => undefined);
	if (!st?.isFile()) return blank;
	// quiet: a file that cannot be read is shown without lines
	const handle = await open(file, 'r').catch(() => undefined);
	if (!handle) return blank;
	try {
		const {bytesRead, buffer} = await handle.read(Buffer.alloc(Math.min(st.size, READ_MAX)), 0, Math.min(st.size, READ_MAX), 0);
		const data = buffer.subarray(0, bytesRead);
		if (data.includes(0)) return {...blank, status: 'binary'};
		const text = data.toString('utf8').replace(/\n$/, '');
		const lines = text === '' ? [] : text.split('\n').map(l => `+${l}`);
		return {...blank, added: lines.length, lines};
	} finally {
		await handle.close();
	}
}

/** `own`: where the repository is in the project ("modules/x/"), so a path of the project finds its files. */
export type RepoDiff = {label: string; own?: string; files: FileDiff[]; more: number; failed?: string};

async function repoDiff(git: Git, dir: string, label: string, own: string, from?: string | null): Promise<RepoDiff> {
	try {
		const head = await git(dir, [...QUIET, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
		const base = from ? from : head.code === 0 ? 'HEAD' : (await git(dir, ['hash-object', '-t', 'tree', '/dev/null'])).stdout.toString('utf8').trim();
		const diff = await git(dir, [...QUIET, 'diff', base, '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--ignore-submodules=dirty', '--src-prefix=a/', '--dst-prefix=b/', '--']);
		if (diff.code !== 0) throw new Error(diff.stderr.trim().slice(0, 300));
		const others = await git(dir, [...QUIET, 'ls-files', '--others', '--exclude-standard', '-z']);
		// A nested repository shows as "dir/"; it has a part of its own.
		const names = others.stdout.toString('utf8').split('\0').filter(n => n !== '' && !n.endsWith('/'));
		const files = [...parsePatch(diff.stdout.toString('utf8')), ...(await Promise.all(names.slice(0, UNTRACKED_MAX).map(n => newFile(dir, n))))];
		return {label, own, files: files.sort((a, b) => (a.name < b.name ? -1 : 1)), more: Math.max(0, names.length - UNTRACKED_MAX)};
	} catch (error) {
		return {label, own, files: [], more: 0, failed: (error as Error).message};
	}
}

async function projectDiffs(git: Git, layout: Layout, project: string, stages: readonly StageRecord[]): Promise<RepoDiff[]> {
	const root = path.join(layout.workplace, project);
	// quiet: no .git there
	const isRepo = async (dir: string) => (await lstat(path.join(dir, '.git')).catch(() => undefined)) !== undefined;
	const nested = (await scanTree(root)).repos.map(rel => ({dir: path.join(root, rel), label: `${project}/${rel}`, own: `${rel}/`}));
	const trees = (
		await Promise.all(
			(await listWorktrees(git, layout, project)).map(async t => {
				const where = `, worktree ${t.name}${t.branch === undefined || t.branch === t.name ? '' : ` (${t.branch})`}`;
				const inner = (await scanTree(t.path)).repos.map(rel => ({dir: path.join(t.path, rel), label: `${project}/${rel}${where}`, own: `${rel}/`}));
				return [{dir: t.path, label: `${project}${where}`, own: ''}, ...inner];
			}),
		)
	).flat();
	const staged = stages.flatMap(s => [
		{dir: s.path, label: `${project}, stage ${s.id}`, own: '', from: s.base},
		...(s.nested ?? []).map(n => ({dir: path.join(s.path, n.path), label: `${project}/${n.path}, stage ${s.id}`, own: `${n.path}/`, from: n.base})),
	]);
	const all: Array<{dir: string; label: string; own: string; from?: string | null}> = [...((await isRepo(root)) ? [{dir: root, label: project, own: ''}] : []), ...nested, ...trees, ...staged];
	const out: RepoDiff[] = [];
	for (let i = 0; i < all.length; i += 8) out.push(...(await Promise.all(all.slice(i, i + 8).map(r => repoDiff(git, r.dir, r.label, r.own, r.from)))));
	return out;
}

const clean = (s: string): string => {
	const t = sanitizeBlock(s.slice(0, WIDTH * 2)).replace(/\n/g, ' ');
	return t.length > WIDTH ? `${t.slice(0, WIDTH)}…` : t;
};

export function renderDiffs(repos: readonly RepoDiff[], perFile: number): StyledBlock[] {
	const blocks: StyledBlock[] = [];
	let left = TOTAL_LINES;
	let hidden = 0;
	for (const repo of repos) {
		if (repo.files.length === 0 && repo.failed === undefined) continue;
		blocks.push(line(span(clean(repo.label), {bold: true})));
		if (repo.failed !== undefined) blocks.push(line(span(`  git failed: ${clean(repo.failed)}`, {tone: 'error'})));
		for (const f of repo.files) {
			if (left <= 0) {
				hidden++;
				continue;
			}
			const note = f.status === 'changed' ? '' : f.status === 'renamed' ? ` renamed from ${clean(f.from ?? '')}` : ` ${f.status}`;
			blocks.push(
				line('  ', span(clean(f.name), {tone: 'accent'}), span(note, {tone: 'muted'}), ' ', span(`+${f.added}`, {tone: 'ok'}), ' ', span(`-${f.removed}`, {tone: 'error'})),
			);
			const shown = f.lines.slice(0, Math.min(perFile, left));
			for (const l of shown) {
				const tone = l.startsWith('+') ? 'ok' : l.startsWith('-') ? 'error' : l.startsWith('@@') ? 'muted' : undefined;
				blocks.push(line('    ', tone === undefined ? clean(l) : span(clean(l), {tone})));
			}
			if (shown.length < f.lines.length) blocks.push(line(span(`    … ${f.lines.length - shown.length} more lines`, {tone: 'muted'})));
			left -= shown.length + 2;
		}
		if (repo.more > 0) blocks.push(line(span(`  … ${repo.more} more new files`, {tone: 'muted'})));
	}
	if (hidden > 0) blocks.push(line(span(`… ${hidden} more changed files; name a file or a folder to see it: diff <project> <path>`, {tone: 'muted'})));
	return blocks;
}

const USAGE = 'diff [<project>] [<path>]';

export function createDiffCommand(deps: {layout: Layout; stateFile: string; git?: Git}): Command {
	const git = deps.git ?? runGit;
	return {
		name: 'diff',
		description: 'Every uncommitted change of the isolated projects, or of one project',
		usage: USAGE,
		args: [
			{name: 'project', description: 'A project in the workplace; omit for every isolated one'},
			{name: 'path', description: 'A file or a folder of it, shown whole'},
		],
		notes: ['Nested repositories, worktrees and stages are included', 'New files count too; ignored ones do not'],
		// It shows files the rules may close to the assistant, which has git of its own.
		agent: 'deny',
		async run(args, ctx) {
			if (args.length > 2) throw commandError('usage', `Usage: ${USAGE}`);
			const [name, only] = args;
			let projects: string[];
			const session = readState(deps.stateFile, deps.layout).session;
			if (name === undefined) {
				projects = session?.isolated.filter(p => findProject(deps.layout, p)?.files) ?? [];
				if (projects.length === 0) return ctx.print('No project is isolated; name one: diff <project>');
			} else {
				const project = checkName(name);
				if (!findProject(deps.layout, project)?.files) throw commandError('not-found', `No project ${project} in the workplace. Run "project list"`);
				projects = [project];
			}
			let repos: RepoDiff[] = [];
			for (const p of projects) repos.push(...(await projectDiffs(git, deps.layout, p, session?.stages.filter(s => s.project === p) ?? [])));
			if (only !== undefined) {
				const want = path.posix.normalize(only).replace(/^\/+|\/+$/g, '');
				repos = repos.map(r => {
					const own = r.own ?? '';
					const hit = (f: string) => want === '.' || `${own}${f}` === want || `${own}${f}`.startsWith(`${want}/`);
					return {label: r.label, files: r.files.filter(f => hit(f.name)), more: 0, ...(r.failed !== undefined && {failed: r.failed})};
				});
			}
			const blocks = renderDiffs(repos, only === undefined ? FILE_LINES : ONE_FILE_LINES);
			if (blocks.length === 0) return ctx.print(`No uncommitted changes in ${projects.join(', ')}${only === undefined ? '' : ` at ${only}`}`);
			const files = repos.flatMap(r => r.files);
			const total = line(
				span(`${files.length} file${files.length === 1 ? '' : 's'} changed `, {bold: true}),
				span(`+${files.reduce((n, f) => n + f.added, 0)}`, {tone: 'ok'}),
				' ',
				span(`-${files.reduce((n, f) => n + f.removed, 0)}`, {tone: 'error'}),
			);
			printStyled(ctx, [...blocks, total]);
		},
	};
}
