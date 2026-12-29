import {commandError, sanitizeBlock} from '../deps/core.js';
import {findProject, listProjects} from '../projects.js';
import {checkName, isName} from '../state.js';
import type {Work} from './work.js';
import {addWorktree, listWorktrees, removeWorktree} from '../worktree.js';

const NAMED = 10;
const named = (paths: readonly string[]): string => sanitizeBlock(paths.slice(0, NAMED).join(', ')) + (paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '');

/** `project worktree …` */
export function worktreeCommands({layout, git, log, load}: Pick<Work, 'layout' | 'git' | 'log' | 'load'>) {
	const isolatedProject = (name: string | undefined): string => {
		const project = checkName(name);
		if (!findProject(layout, project)?.files) throw commandError('not-found', `No project ${project} in the workplace. Run "project list"`);
		if (!load().session?.isolated.includes(project)) throw commandError('not-isolated', `${project} is read-only; run "project isolate ${project}" first`);
		return project;
	};
	const treeName = (name: string | undefined): string => {
		if (!isName(name)) throw commandError('invalid', 'Invalid worktree name: use letters, digits, ".", "_" or "-" (up to 64)');
		return name;
	};

	const worktreeAdd = async (rawProject: string, rawName: string, options: {from?: string; nested: boolean}): Promise<string> => {
		const project = isolatedProject(rawProject);
		const t = await addWorktree({git, layout, project, name: treeName(rawName), ...options});
		log.info('worktree added', {created: t.created, links: t.links, nested: t.nested.length});
		return [
			t.path,
			`On the ${t.created ? 'new ' : ''}branch ${t.branch}; uncommitted changes of ${project} are not in it.${t.links > 0 ? ' Its node_modules link to the packages of the project; what you install here stays here.' : ''}`,
			...(t.nested.length > 0 ? [`On branches of that name too, each a repository to commit in: ${named(t.nested)}.`] : []),
			...(t.left.length > 0 ? [`Left out: ${named(t.left)}.`] : []),
		].join('\n');
	};

	const worktreeList = async (name: string | undefined): Promise<string> => {
		if (name !== undefined && !findProject(layout, checkName(name))?.files) throw commandError('not-found', `No project ${name} in the workplace. Run "project list"`);
		const names = name === undefined ? listProjects(layout).filter(p => p.files).map(p => p.name) : [name];
		const rows: string[] = [];
		for (const p of names) for (const t of await listWorktrees(git, layout, p)) rows.push(`${p}  ${t.name}  ${t.branch ?? 'no branch'}  ${t.path}`);
		return rows.length === 0 ? 'No worktrees' : sanitizeBlock(rows.join('\n'));
	};

	const worktreeRemove = async (rawProject: string, rawName: string, force: boolean): Promise<string> => {
		const project = isolatedProject(rawProject);
		const t = await removeWorktree({git, layout, project, name: treeName(rawName), force});
		log.info('worktree removed', {force});
		const stays = t.kept.length > 0 ? ` It stays in ${named(t.kept)} too, with commits of its own or from before.` : '';
		return `Removed the worktree ${t.name} of ${project}.${t.branch === undefined ? '' : ` Its branch ${t.branch} stays.`}${stays}`;
	};

	return {worktreeAdd, worktreeList, worktreeRemove};
}
