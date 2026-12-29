import type {Subcommand} from '../../../../src/api.js';

export const STAGES_AT_ONCE = 8;
export const LINE = 'project list | new <project> | isolate <project>… | rules [<project>] | stage make|list|apply|remove … | worktree add|list|remove | finish [--force]';
export const USAGE = 'project <subcommand>';
const PROJECT = {name: 'project', description: 'A project in the workplace or a docs-only one'};

const FORCE = {name: '--force', description: 'Also when changes are lost by it'};

export const subcommands: Subcommand[] = [
	{name: 'list', aliases: ['ls'], usage: 'project list', description: 'List the projects, what is isolated and the stages', agent: 'safe'},
	{
		name: 'new',
		usage: 'project new <project>',
		description: 'Create a docs-only project: an empty docs folder, no workplace folder',
		args: [{name: 'project', description: 'Name of the new project'}],
		agent: 'confirm',
	},
	{
		name: 'isolate',
		usage: 'project isolate <project>…',
		description: 'Make projects and their docs writable for this work session',
		args: [PROJECT],
		agent: 'confirm',
	},
	{
		name: 'stage',
		usage: 'project stage <subcommand>',
		description: 'Copies of a project for parallel work (an agent in each), and their changes back into it',
		args: [{name: 'subcommand', description: 'make, list, apply or remove'}],
		agent: 'confirm',
		subcommands: [
			{
				name: 'make',
				usage: 'project stage make <project> [<count>]',
				description: 'Copy a project into a new stage, or several; prints the path of each',
				args: [PROJECT, {name: 'count', description: `How many stages, up to ${STAGES_AT_ONCE}; one without it`}],
				// Only a new copy; it is writable only when the user has isolated the project.
				agent: 'safe',
			},
			{
				name: 'list',
				aliases: ['ls'],
				usage: 'project stage list [<project>]',
				description: 'The stages with their folders, and which have changes that are not in the project yet',
				args: [{name: 'project', description: 'Project name; omit for every project'}],
				agent: 'safe',
			},
			{
				name: 'apply',
				usage: 'project stage apply <project> <stageid>…',
				description: "Merge the changes of stages into the project (as uncommitted changes), one after another",
				args: [PROJECT, {name: 'stageid', description: 'The stages, as project list shows them'}],
				agent: 'confirm',
			},
			{
				name: 'remove',
				aliases: ['rm'],
				usage: 'project stage remove <project> <stageid>… [--force]',
				description: 'Delete stages; refuses changes that were not applied',
				args: [PROJECT, {name: 'stageid', description: 'The stages, as project list shows them'}],
				options: [FORCE],
				agent: 'confirm',
			},
		],
	},
	{
		name: 'worktree',
		aliases: ['wt'],
		usage: 'project worktree <subcommand>',
		description: 'Git worktrees of a project: branches worked on side by side, each in its own folder',
		args: [{name: 'subcommand', description: 'add, list or remove'}],
		agent: 'confirm',
		subcommands: [
			{
				name: 'add',
				usage: 'project worktree add <project> <name> [--from <commit>] [--no-nested]',
				description: 'Make a worktree on the branch <name>, with one of every nested repository; prints its folder',
				args: [PROJECT, {name: 'name', description: 'Name of the worktree and of its branch'}],
				options: [{name: '--from', value: 'commit', description: 'Where a new branch starts; the project\'s current commit without it'}, {name: '--no-nested', description: 'Leave the nested repositories out'}],
				agent: 'confirm',
			},
			{
				name: 'list',
				aliases: ['ls'],
				usage: 'project worktree list [<project>]',
				description: 'List the worktrees',
				args: [{name: 'project', description: 'Project name; omit for every project'}],
				agent: 'safe',
			},
			{
				name: 'remove',
				aliases: ['rm'],
				usage: 'project worktree remove <project> <name> [--force]',
				description: 'Delete a worktree\'s folder; its branch and commits stay',
				args: [PROJECT, {name: 'name', description: 'The worktree, as project worktree list shows it'}],
				options: [FORCE],
				agent: 'confirm',
			},
		],
	},
	{
		name: 'rules',
		usage: 'project rules [<project>]',
		description: "Show a project's rules file (what the assistant may not read or change), or which projects have one",
		args: [{name: 'project', description: 'Project name; omit to list every project'}],
		agent: 'safe',
	},
	{name: 'finish', usage: 'project finish [--force]', description: 'End the work session: all read-only again, stages removed; refuses changes that were not applied', options: [FORCE], agent: 'confirm'},
];
