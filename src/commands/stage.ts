import path from 'node:path';
import {applyStage, type StageState, stageState} from '../apply.js';
import {STAGES_AT_ONCE} from './spec.js';
import {commandError, sanitizeBlock} from '../deps/core.js';
import {findProject} from '../projects.js';
import {makeStage, removeStage} from '../stage.js';
import {checkName, type ProjectState, type Session, type StageRecord} from '../state.js';
import {plural, type Work} from './work.js';

const stateText = (s: StageState): string =>
	s.kind === 'pending' ? `${plural(s.files, 'changed file')} not applied` : s.kind === 'unknown' ? `cannot tell what changed: ${s.reason}` : s.kind === 'applied' ? 'applied' : s.kind === 'gone' ? 'its folder is gone' : 'no changes';

/** `project stage …` */
export function stageCommands({layout, git, log, load, save, startSession}: Work) {
	const stageMake = async (name: string, rawCount = '1'): Promise<string> => {
		const project = checkName(name);
		if (!/^[1-9]$/.test(rawCount) || Number(rawCount) > STAGES_AT_ONCE) throw commandError('invalid', `The count must be a number from 1 to ${STAGES_AT_ONCE}`);
		const info = findProject(layout, project);
		if (!info) throw commandError('not-found', `Unknown project: ${project}. Run "project list"`);
		if (!info.files) throw commandError('invalid', `${project} has docs only, nothing to stage`);
		const paths: string[] = [];
		for (let i = 0; i < Number(rawCount); i++) paths.push(await stageOne(project));
		return paths.join('\n');
	};

	const stageOne = async (project: string): Promise<string> => {
		const state = load();
		const s = startSession(state);
		const id = s.nextStage;
		s.nextStage += 1;
		save(state);
		const record = await makeStage({layout, session: s, project, id, git});
		const fresh = load();
		if (!fresh.session || fresh.session.id !== s.id) throw new Error('The work session ended while the stage was being made');
		fresh.session.stages.push(record);
		save(fresh);
		log.info('stage made', {id, isolated: fresh.session.isolated.includes(project), nested: record.nested?.length ?? 0, links: record.links?.length ?? 0});
		return record.path;
	};

	const findStages = (state: ProjectState, project: string, rawIds: string[]): {session: Session; stages: StageRecord[]} => {
		const stages = [...new Set(rawIds)].map(rawId => {
			if (!/^[1-9][0-9]{0,8}$/.test(rawId)) throw commandError('invalid', 'The stage id must be a number');
			const stage = state.session?.stages.find(x => x.project === project && x.id === Number(rawId));
			if (!stage) throw commandError('not-found', `No stage ${rawId} of ${project} in this work session. Run "project list"`);
			return stage;
		});
		return {session: state.session as Session, stages};
	};

	const stageApply = async (name: string, rawIds: string[]): Promise<string> => {
		const project = checkName(name);
		const {session: s, stages} = findStages(load(), project, rawIds);
		if (!s.isolated.includes(project)) throw commandError('not-isolated', `${project} is read-only; run "project isolate ${project}" first`);
		const done: string[] = [];
		for (const [i, stage] of stages.entries()) {
			try {
				done.push(await applyOne(project, stage));
			} catch (error) {
				const rest = stages.slice(i + 1).map(x => x.id);
				if (stages.length === 1) throw error;
				throw new Error([...done, (error as Error).message, ...(rest.length > 0 ? [`Not tried: ${rest.join(', ')}.`] : [])].join('\n'));
			}
		}
		return done.join('\n');
	};

	const applyOne = async (project: string, stage: StageRecord): Promise<string> => {
		const {id} = stage;
		const result = await applyStage({layout, stage, git});
		const changed = result.repos.filter(r => r.outcome !== 'unchanged');
		const conflicts = changed.filter(r => r.outcome === 'conflicts').length;
		const failed = changed.filter(r => r.outcome === 'failed').length;
		if (changed.length > 0 && conflicts + failed === 0) {
			const state = load();
			const record = state.session?.stages.find(x => x.project === project && x.id === id);
			if (record) {
				record.applied = result.digest;
				save(state);
			}
		}
		log.info('stage applied', {id, files: result.files, repos: changed.length, conflicts, failed, legacy: result.legacy});
		const target = path.join(layout.workplace, project);
		const note = result.legacy && result.legacyNested
			? [`Stage ${id} was made before nested repositories were recorded; only the outer repository was applied.`]
			: [];
		if (changed.length === 0) return [`Stage ${id} has no changes; ${target} is unchanged.`, ...note].join('\n');
		const only = changed[0];
		if (changed.length === 1 && only?.repo === '' && only.outcome === 'applied') {
			return [`Applied stage ${id} to ${target}: ${plural(result.files, 'file')} changed, left uncommitted. The stage is kept.`, ...note].join('\n');
		}
		const lines = changed.map(r => {
			const label = r.repo === '' ? '. ' : r.repo;
			if (r.outcome === 'applied') return `  ${label}: ${plural(r.files, 'file')} changed`;
			if (r.outcome === 'conflicts') return `  ${label}: conflicts in: ${r.detail ?? ''}`;
			return `  ${label}: not applied: ${r.detail ?? ''}`;
		});
		const report = [`Applied stage ${id} to ${target}:`, ...lines, ...note, 'Left uncommitted. The stage is kept.'].join('\n');
		if (conflicts > 0 || failed > 0) throw new Error(report);
		return report;
	};

	const stageList = async (name: string | undefined): Promise<string> => {
		const only = name === undefined ? undefined : checkName(name);
		const stages = (load().session?.stages ?? []).filter(s => only === undefined || s.project === only);
		if (stages.length === 0) return 'No stages';
		const rows: string[] = [];
		for (const s of stages) rows.push(`${s.project}  ${s.id}  ${s.path}  ${stateText(await stageState(git, s))}`);
		return sanitizeBlock(rows.join('\n'));
	};

	/** Changes that never reached the project stop what would delete them. */
	const refuseLoss = async (stages: readonly StageRecord[], kept: string): Promise<void> => {
		const lost: string[] = [];
		for (const s of stages) {
			const state = await stageState(git, s);
			if (state.kind === 'pending' || state.kind === 'unknown') lost.push(`  stage ${s.id} of ${s.project}: ${stateText(state)}`);
		}
		if (lost.length > 0) {
			throw new Error(sanitizeBlock(`Changes would be lost. ${kept}\n${lost.join('\n')}\nApply them with "project stage apply", or add --force when they are not needed or are in the project already.`));
		}
	};

	const stageRemove = async (name: string, rawIds: string[], force: boolean): Promise<string> => {
		const project = checkName(name);
		const state = load();
		const {session, stages} = findStages(state, project, rawIds);
		if (!force) await refuseLoss(stages, 'Nothing was removed.');
		for (const stage of stages) {
			await removeStage(layout, session.id, stage);
			session.stages = session.stages.filter(x => x !== stage);
			save(state);
		}
		log.info('stages removed', {count: stages.length});
		return `Removed ${stages.length === 1 ? 'stage' : 'stages'} ${stages.map(x => x.id).join(', ')} of ${project}.`;
	};

	return {stageMake, stageList, stageApply, stageRemove, refuseLoss};
}
