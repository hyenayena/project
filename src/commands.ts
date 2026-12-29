import {mkdir} from 'node:fs/promises';
import path from 'node:path';
import type {Command, Logger, StyledBlock, StyledSpan} from '../../../src/api.js';
import {LINE, subcommands, USAGE} from './commands/spec.js';
import {commandError, line, printStyled, sanitizeBlock, span, table} from './deps/core.js';
import {type Git, runGit} from './git.js';
import {noopLog} from './deps/host.js';
import {findProject, listProjects} from './projects.js';
import {ensureProjectRules, readProjectRules} from './rules-store.js';
import {checkName, type Layout, newSessionId, type ProjectState, readState, type Session, STATE_FILE, writeState} from './state.js';
import {removeStage} from './stage.js';
import {stageCommands} from './commands/stage.js';
import {plural, takeFlag, type Work} from './commands/work.js';
import {worktreeCommands} from './commands/worktree.js';
import {listWorktrees} from './worktree.js';

export type ProjectDeps = {
	layout: Layout;
	dataDir: string;
	log?: Logger;
	git?: Git;
	now?: () => Date;
};

export function createProjectCommand(deps: ProjectDeps): Command {
	const {layout} = deps;
	const log = deps.log ?? noopLog;
	const git = deps.git ?? runGit;
	const now = deps.now ?? (() => new Date());
	const file = path.join(deps.dataDir, STATE_FILE);

	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(fn: () => Promise<T>): Promise<T> => {
		const next = queue.then(fn, fn);
		// quiet: only the order matters here; the caller gets the failure
		queue = next.catch(() => {});
		return next;
	};

	const load = (): ProjectState => readState(file, layout);
	const save = (state: ProjectState): void => writeState(file, state);
	const startSession = (state: ProjectState): Session => {
		state.session ??= {id: newSessionId(), startedAt: now().toISOString(), isolated: [], nextStage: 1, stages: []};
		return state.session;
	};

	const work: Work = {layout, git, log, load, save, startSession};
	const {stageMake, stageList, stageApply, stageRemove, refuseLoss} = stageCommands(work);
	const {worktreeAdd, worktreeList, worktreeRemove} = worktreeCommands(work);

	const ensureRules = (): void => {
		try {
			ensureProjectRules(deps.dataDir, layout, log);
		} catch (error) {
			log.warn('project rules not ensured', {err: error});
		}
	};

	const rules = (name: string | undefined): string => {
		if (name === undefined) {
			const rows = listProjects(layout)
				.filter(p => p.files)
				.map(p => `  ${p.name}: ${readProjectRules(deps.dataDir, p.name).state === 'ok' ? 'rules file' : 'no rules file'}`);
			return rows.length === 0 ? 'No projects in the workplace' : ['Projects:', ...rows].join('\n');
		}
		const project = checkName(name);
		const read = readProjectRules(deps.dataDir, project);
		if (read.state === 'missing') return `${project}: no rules file`;
		if (read.state !== 'ok') return `${project}: the rules file is not usable (${read.state === 'too-large' ? 'too large' : 'not a regular file'})`;
		return [`${project}: ${read.file}`, sanitizeBlock(read.text ?? '')].join('\n');
	};

	const list = async (): Promise<StyledBlock[]> => {
		const state = load();
		const projects = listProjects(layout);
		const s = state.session;
		const blocks: StyledBlock[] = [];
		const trees = new Map<string, string[]>();
		for (const p of projects) if (p.files) trees.set(p.name, (await listWorktrees(git, layout, p.name)).map(t => t.name));
		if (projects.length === 0) blocks.push(line(`No projects in ${layout.workplace} or ${layout.md}`));
		else {
			blocks.push(line(span('Projects', {bold: true}), span(` (files in ${layout.workplace}, docs in ${layout.md}):`, {tone: 'muted'})));
			const rows = projects.map(p => {
				const where = p.files && p.docs ? 'files, docs' : p.files ? 'files' : 'docs only';
				const stateCell: (string | StyledSpan)[] = [];
				if (s?.isolated.includes(p.name)) stateCell.push(span('isolated', {tone: 'ok'}));
				const stages = s?.stages.filter(x => x.project === p.name).map(x => x.id) ?? [];
				if (stages.length > 0) {
					if (stateCell.length > 0) stateCell.push('  ');
					stateCell.push(span(`stages ${stages.join(', ')}`, {tone: 'accent'}));
				}
				const own = trees.get(p.name) ?? [];
				if (own.length > 0) {
					if (stateCell.length > 0) stateCell.push('  ');
					stateCell.push(span(`worktrees ${own.join(', ')}`, {tone: 'accent'}));
				}
				return [span(p.name, {bold: true}), span(where, {tone: 'muted'}), stateCell];
			});
			blocks.push(table(rows, {head: ['Project', 'Where', 'State']}));
		}
		if (!s) blocks.push(line(span('No work session: every project is read-only.', {tone: 'muted'})));
		else {
			const iso = s.isolated.length > 0 ? `isolated ${s.isolated.join(', ')}` : 'nothing isolated';
			blocks.push(line(span('Work session ', {bold: true}), span(s.id, {tone: 'accent'}), `: ${iso}, ${plural(s.stages.length, 'stage')}.`));
		}
		return blocks;
	};

	const create = async (name: string): Promise<string> => {
		const project = checkName(name);
		if (findProject(layout, project)) throw commandError('invalid', `Project ${project} already exists. Run "project list"`);
		const dir = path.join(layout.md, project);
		await mkdir(dir, {recursive: true});
		ensureRules();
		log.info('project created');
		return [
			`Created docs-only project ${project}: ${dir}`,
			`It is read-only like every project; run "project isolate ${project}" to work on it.`,
		].join('\n');
	};

	const isolate = async (names: string[]): Promise<string> => {
		if (names.length === 0) throw commandError('usage', 'Usage: project isolate <project>…');
		const wanted = [...new Set(names.map(checkName))];
		for (const name of wanted) {
			if (!findProject(layout, name)) throw commandError('not-found', `Unknown project: ${name}. Run "project list"`);
		}
		const state = load();
		const s = startSession(state);
		for (const name of wanted) if (!s.isolated.includes(name)) s.isolated.push(name);
		for (const name of wanted) await mkdir(path.join(layout.md, name), {recursive: true});
		save(state);
		ensureRules();
		log.info('isolated', {count: wanted.length, total: s.isolated.length});
		const writable = wanted.flatMap(n => [
			...(findProject(layout, n)?.files ? [path.join(layout.workplace, n)] : []),
			path.join(layout.md, n),
		]);
		return [
			`Isolated ${wanted.join(', ')} (work session ${s.id}). Writable now: ${s.isolated.join(', ')}; every other project stays read-only.`,
			...writable.map(p => `  ${p}`),
		].join('\n');
	};

	const finish = async (force: boolean): Promise<string> => {
		const state = load();
		const s = state.session;
		if (!s) return 'No work session to finish; every project is already read-only.';
		if (!force) await refuseLoss(s.stages, 'The work session goes on.');
		const failed = [];
		for (const stage of s.stages) {
			try {
				await removeStage(layout, s.id, stage);
			} catch (error) {
				log.warn('stage not removed', {id: stage.id, err: error});
				failed.push(stage);
			}
		}
		if (failed.length > 0) {
			s.isolated = [];
			s.stages = failed;
			save(state);
			throw new Error(`Could not remove ${plural(failed.length, 'stage')}: ${failed.map(f => f.path).join(', ')}. Run "project finish" again`);
		}
		const removed = s.stages.length;
		const names = s.isolated;
		state.session = null;
		save(state);
		log.info('session finished', {stages: removed});
		const readOnly = names.length > 0 ? ` The docs and task files of ${names.join(', ')} are read-only now ("project isolate <name>" to change a task).` : '';
		return `Work session ${s.id} finished: every project is read-only, ${plural(removed, 'stage')} removed.${readOnly}`;
	};

	return {
		name: 'project',
		description: 'Projects in the workplace: isolate them for writing, stage copies',
		usage: USAGE,
		args: [{name: 'subcommand', description: 'What to do; see the subcommands'}],
		notes: ['Every project is read-only until it is isolated', 'Agents that change one project at the same time: a stage for each ("project stage make <project> <count>"), then "project stage apply" with their ids'],
		agent: 'confirm',
		subcommands,
		async run(args, ctx) {
			const [sub, ...rest] = args;
			const exact = (n: number, usage: string): void => {
				if (rest.length !== n) throw commandError('usage', `Usage: ${usage}`);
			};
			switch (sub) {
				case undefined:
				case 'help':
					return ctx.showHelp ? ctx.showHelp() : ctx.print(USAGE);
				case 'list':
				case 'ls':
					exact(0, 'project list');
					printStyled(ctx, await serial(list));
					return;
				case 'new':
					exact(1, 'project new <project>');
					ctx.print(await serial(() => create(rest[0] as string)));
					return;
				case 'isolate':
					ctx.print(await serial(() => isolate(rest)));
					return;
				case 'stage': {
					const [action, ...more] = rest;
					const {on: force, rest: ids} = takeFlag(more, '--force');
					if (action === 'make' && (more.length === 1 || more.length === 2)) ctx.print(await serial(() => stageMake(more[0] as string, more[1])));
					else if ((action === 'list' || action === 'ls') && more.length <= 1) ctx.print(await serial(() => stageList(more[0])));
					else if (action === 'apply' && more.length >= 2) ctx.print(await serial(() => stageApply(more[0] as string, more.slice(1))));
					else if ((action === 'remove' || action === 'rm') && ids.length >= 2) ctx.print(await serial(() => stageRemove(ids[0] as string, ids.slice(1), force)));
					else throw commandError('usage', 'Usage: project stage make <project> [<count>] | project stage list [<project>] | project stage apply <project> <stageid>… | project stage remove <project> <stageid>… [--force]');
					return;
				}
				case 'worktree':
				case 'wt': {
					const [action, ...more] = rest;
					if ((action === 'list' || action === 'ls') && more.length <= 1) return ctx.print(await serial(() => worktreeList(more[0])));
					if (action === 'add') {
						const {on: alone, rest: args} = takeFlag(more, '--no-nested');
						if (args.length === 2 || (args.length === 4 && args[2] === '--from')) {
							return ctx.print(await serial(() => worktreeAdd(args[0] as string, args[1] as string, {nested: !alone, ...(args[3] !== undefined && {from: args[3]})})));
						}
					}
					const {on: force, rest: names} = takeFlag(more, '--force');
					if ((action === 'remove' || action === 'rm') && names.length === 2) return ctx.print(await serial(() => worktreeRemove(names[0] as string, names[1] as string, force)));
					throw commandError('usage', 'Usage: project worktree add <project> <name> [--from <commit>] [--no-nested] | project worktree list [<project>] | project worktree remove <project> <name> [--force]');
				}
				case 'rules':
					if (rest.length > 1) throw commandError('usage', 'Usage: project rules [<project>]');
					ctx.print(await serial(async () => rules(rest[0])));
					return;
				case 'finish':
					if (takeFlag(rest, '--force').rest.length > 0) throw commandError('usage', 'Usage: project finish [--force]');
					ctx.print(await serial(() => finish(rest.length > 0)));
					return;
				default:
					throw commandError('usage', `Unknown subcommand: ${sub.slice(0, 64)}. Usage: ${LINE}`);
			}
		},
	};
}
