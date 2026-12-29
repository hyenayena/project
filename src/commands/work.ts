import type {Logger} from '../../../../src/api.js';
import type {Git} from '../git.js';
import type {Layout, ProjectState, Session} from '../state.js';

/** What the parts of the project command share. */
export type Work = {
	layout: Layout;
	git: Git;
	log: Logger;
	load: () => ProjectState;
	save: (state: ProjectState) => void;
	startSession: (state: ProjectState) => Session;
};

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Takes a flag out of the arguments. */
export function takeFlag(args: readonly string[], flag: string): {on: boolean; rest: string[]} {
	const rest = args.filter(a => a !== flag);
	return {on: rest.length < args.length, rest};
}
