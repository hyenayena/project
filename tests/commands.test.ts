import assert from 'node:assert/strict';
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import type {StyledBlock, StyledSpan} from '../../../src/api.js';
import {createProjectCommand} from '../src/commands.js';
import {createDiffCommand} from '../src/diff.js';
import plugin, {createPlugin, layoutFor} from '../src/index.js';
import {DEFAULT_RULES, ensureProjectRules} from '../src/rules-store.js';
import {STATE_FILE} from '../src/state.js';
import {context, git, noopLog, repo, sandbox} from './helpers.js';

const box = sandbox('commands');
after(box.cleanup);
const {layout} = box;
repo(path.join(layout.workplace, 'web'), {'a.txt': 'a\n'});
repo(path.join(layout.workplace, 'api'), {'b.txt': 'b\n'});
mkdirSync(path.join(layout.md, 'notes'));
mkdirSync(path.join(layout.md, 'web'));

const command = createProjectCommand({layout, dataDir: box.dataDir, log: noopLog});
const stateFile = path.join(box.dataDir, STATE_FILE);
const state = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {session: null});
const failure = (kind: string, pattern: RegExp) => (error: Error & {kind?: string}) => error.kind === kind && pattern.test(error.message);
const run = async (...args: string[]): Promise<string> => {
	const {printed, ctx} = context();
	await command.run(args, ctx);
	return printed.join('\n');
};

describe('project command', () => {
	it('declares agent policies: list is safe, everything that changes access asks', () => {
		const policy = Object.fromEntries((command.subcommands ?? []).map(s => [s.name, s.agent]));
		assert.deepEqual(policy, {list: 'safe', new: 'confirm', isolate: 'confirm', stage: 'confirm', worktree: 'confirm', rules: 'safe', finish: 'confirm'});
		const stage = command.subcommands!.find(s => s.name === 'stage')!;
		assert.deepEqual(stage.subcommands!.map(s => [s.name, s.agent]), [['make', 'safe'], ['list', 'safe'], ['apply', 'confirm'], ['remove', 'confirm']]);
		assert.equal(command.agent, 'confirm');
	});

	it('lists workplace and docs-only projects with no session', async () => {
		const out = await run('list');
		assert.match(out, /^api  files$/m);
		assert.match(out, /^notes  docs only$/m);
		assert.match(out, /^web  files, docs$/m);
		assert.match(out, /No work session: every project is read-only/);
		assert.equal(await run(), 'project <subcommand>');
		let shown = 0;
		const {printed, ctx} = context();
		await command.run(['help'], {...ctx, showHelp: () => void shown++});
		assert.deepEqual([shown, printed], [1, []]);
	});

	it('isolates known projects only, creating their docs folder', async () => {
		await assert.rejects(run('isolate'), failure('usage', /Usage: project isolate/));
		await assert.rejects(run('isolate', 'ghost'), failure('not-found', /Unknown project: ghost/));
		await assert.rejects(run('isolate', '../web'), failure('invalid', /Invalid project name/));
		assert.equal(state().session, null, 'a failed isolate starts no session');
		const out = await run('isolate', 'api', 'notes', 'api');
		assert.match(out, /Isolated api, notes \(work session [0-9a-f]{8}\)/);
		assert.ok(existsSync(path.join(layout.md, 'api')));
		assert.deepEqual(state().session.isolated, ['api', 'notes']);
		assert.match(await run('list'), /^api  files, docs  isolated$/m);
	});

	it('creates docs-only projects, never over an existing one', async () => {
		await assert.rejects(run('new'), /Usage: project new <project>/);
		await assert.rejects(run('new', 'a', 'b'), /Usage: project new <project>/);
		await assert.rejects(run('new', '../evil'), /Invalid project name/);
		await assert.rejects(run('new', 'api'), /Project api already exists/);
		await assert.rejects(run('new', 'notes'), /Project notes already exists/);
		const out = await run('new', 'draft');
		assert.match(out, /^Created docs-only project draft: /);
		assert.match(out, /run "project isolate draft"/);
		assert.ok(existsSync(path.join(layout.md, 'draft')));
		assert.ok(!existsSync(path.join(layout.workplace, 'draft')));
		assert.match(await run('list'), /^draft  docs only$/m);
		assert.ok(!state().session?.isolated.includes('draft'), 'a new project is not isolated');
	});

	it('makes stages with unique ids and prints only the absolute path', async () => {
		const sid = state().session.id;
		const first = await run('stage', 'make', 'web');
		const second = await run('stage', 'make', 'web');
		assert.equal(first, path.join(layout.stage, `web-stage-${sid}-1`));
		assert.equal(second, path.join(layout.stage, `web-stage-${sid}-2`));
		assert.ok(existsSync(path.join(second, 'a.txt')));
		await assert.rejects(run('stage', 'make', 'notes'), /docs only/);
		await assert.rejects(run('stage', 'make'), /Usage: project stage make/);
		assert.match(await run('list'), /web .*stages 1, 2/);
	});

	it('prints the list as styled blocks with tones', async () => {
		const {printed, ctx} = context();
		const styled: StyledBlock[][] = [];
		await command.run(['list'], {...ctx, printStyled: blocks => void styled.push([...blocks])});
		assert.deepEqual(printed, []);
		const [blocks] = styled;
		assert.deepEqual(blocks?.map(b => b.kind), ['line', 'table', 'line']);
		const [intro, grid, session] = blocks as [Extract<StyledBlock, {kind: 'line'}>, Extract<StyledBlock, {kind: 'table'}>, Extract<StyledBlock, {kind: 'line'}>];
		assert.deepEqual(intro.spans[0], {text: 'Projects', bold: true});
		assert.equal((intro.spans[1] as StyledSpan).tone, 'muted');
		assert.deepEqual(grid.head, ['Project', 'Where', 'State']);
		const row = (name: string) => grid.rows.find(r => (r[0] as StyledSpan).text === name)!;
		assert.deepEqual(row('api'), [{text: 'api', bold: true}, {text: 'files, docs', tone: 'muted'}, [{text: 'isolated', tone: 'ok'}]]);
		assert.deepEqual(row('web')[2], [{text: 'stages 1, 2', tone: 'accent'}]);
		assert.deepEqual(row('notes')[1], {text: 'docs only', tone: 'muted'});
		assert.deepEqual(session.spans.slice(0, 2), [{text: 'Work session ', bold: true}, {text: state().session.id, tone: 'accent'}]);
		assert.equal(session.spans[2], ': isolated api, notes, 2 stages.');
	});

	it('applies only stages of isolated projects', async () => {
		const sid = state().session.id;
		const stage = path.join(layout.stage, `web-stage-${sid}-1`);
		writeFileSync(path.join(stage, 'a.txt'), 'staged\n');
		await assert.rejects(run('stage', 'apply', 'web', '1'), failure('not-isolated', /web is read-only; run "project isolate web" first/));
		await run('isolate', 'web');
		assert.match(await run('list'), /^web  files, docs  isolated  stages 1, 2$/m);
		const {ctx} = context();
		let cell: unknown;
		await command.run(['list'], {...ctx, printStyled: blocks => {
			const grid = blocks.find(b => b.kind === 'table') as Extract<StyledBlock, {kind: 'table'}>;
			cell = grid.rows.find(r => (r[0] as StyledSpan).text === 'web')![2];
		}});
		assert.deepEqual(cell, [{text: 'isolated', tone: 'ok'}, '  ', {text: 'stages 1, 2', tone: 'accent'}]);
		await assert.rejects(run('stage', 'apply', 'web', '9'), /No stage 9 of web/);
		await assert.rejects(run('stage', 'apply', 'web', 'x'), /must be a number/);
		assert.match(await run('stage', 'apply', 'web', '1'), /Applied stage 1 to .*web: 1 file changed, left uncommitted/);
		assert.equal(readFileSync(path.join(layout.workplace, 'web', 'a.txt'), 'utf8'), 'staged\n');
		assert.ok(existsSync(stage), 'the stage is kept');
		git(path.join(layout.workplace, 'web'), 'checkout', '--', '.');
	});

	it('makes several stages at once, applies them together, shows them in diff and removes them', async () => {
		const web = path.join(layout.workplace, 'web');
		const paths = (await run('stage', 'make', 'web', '2')).split('\n');
		assert.equal(paths.length, 2);
		const ids = paths.map(p => p.split('-').pop() as string);
		writeFileSync(path.join(paths[0]!, 'first.txt'), '1\n');
		writeFileSync(path.join(paths[1]!, 'second.txt'), '2\n');
		git(paths[1]!, 'add', '-A');
		git(paths[1]!, 'commit', '-qm', 'in the stage');
		const {printed, ctx} = context();
		await createDiffCommand({layout, stateFile}).run(['web'], ctx);
		assert.match(printed.join('\n'), new RegExp(`web, stage ${ids[1]}\\n +second\\.txt`));
		assert.match(await run('stage', 'apply', 'web', ...ids), new RegExp(`Applied stage ${ids[0]} [^]*Applied stage ${ids[1]} `));
		assert.ok(existsSync(path.join(web, 'first.txt')) && existsSync(path.join(web, 'second.txt')));
		for (const f of ['first.txt', 'second.txt']) rmSync(path.join(web, f));
		assert.match(await run('stage', 'remove', 'web', ids[0]!), /Removed stage/);
		assert.ok(!existsSync(paths[0]!) && existsSync(paths[1]!));
		await assert.rejects(run('stage', 'apply', 'web', ids[0]!), failure('not-found', /No stage/));
		await assert.rejects(run('stage', 'make', 'web', '9'), failure('invalid', /from 1 to 8/));
		await run('stage', 'remove', 'web', ids[1]!);
	});

	it('finish removes the stages and ends the session', async () => {
		const sid = state().session.id;
		const out = await run('finish');
		assert.match(out, new RegExp(`Work session ${sid} finished: every project is read-only, 2 stages removed`));
		assert.match(out, /The docs and task files of .*\bapi\b.* are read-only now/);
		assert.ok(!existsSync(path.join(layout.stage, `web-stage-${sid}-1`)));
		assert.equal(state().session, null);
		assert.match(await run('finish'), /No work session to finish/);
		const next = await run('stage', 'make', 'api');
		assert.doesNotMatch(next, new RegExp(sid), 'a new session gets a new id');
		assert.doesNotMatch(await run('finish'), /task files/);
	});

	it('rejects unknown subcommands and extra arguments', async () => {
		await assert.rejects(run('nope'), failure('usage', /Unknown subcommand: nope/));
		await assert.rejects(run('list', 'x'), failure('usage', /Usage: project list/));
		await assert.rejects(run('finish', 'x'), failure('usage', /Usage: project finish/));
	});
});

describe('stage apply with nested repositories', () => {
	const mono = path.join(layout.workplace, 'mono');
	repo(mono, {'.gitignore': 'modules/\n', 'a.txt': 'a\n'});
	repo(path.join(mono, 'modules', 'a'), {'x.txt': 'x\n'});
	repo(path.join(mono, 'modules', 'b'), {'y.txt': 'y\n'});

	it('reports every changed repository, and fails when one has conflicts', async () => {
		await run('isolate', 'mono');
		const first = await run('stage', 'make', 'mono');
		const id = path.basename(first).split('-').pop();
		writeFileSync(path.join(first, 'a.txt'), 'outer\n');
		writeFileSync(path.join(first, 'modules', 'a', 'x.txt'), 'nested\n');
		assert.equal(
			await run('stage', 'apply', 'mono', id ?? ''),
			`Applied stage ${id} to ${mono}:\n  . : 1 file changed\n  modules/a: 1 file changed\nLeft uncommitted. The stage is kept.`,
		);
		git(mono, 'checkout', '--', '.');
		git(path.join(mono, 'modules', 'a'), 'checkout', '--', '.');

		const second = await run('stage', 'make', 'mono');
		const id2 = path.basename(second).split('-').pop() ?? '';
		writeFileSync(path.join(second, 'modules', 'a', 'x.txt'), 'stage side\n');
		writeFileSync(path.join(second, 'modules', 'b', 'y.txt'), 'y changed\n');
		writeFileSync(path.join(mono, 'modules', 'a', 'x.txt'), 'project side\n');
		git(path.join(mono, 'modules', 'a'), 'commit', '-qam', 'project side');
		await assert.rejects(
			run('stage', 'apply', 'mono', id2),
			/Error: Applied stage \d+ to .*mono:\n {2}modules\/a: conflicts in: x\.txt\n {2}modules\/b: 1 file changed\nLeft uncommitted/,
		);
		assert.equal(readFileSync(path.join(mono, 'modules', 'b', 'y.txt'), 'utf8'), 'y changed\n');

		const third = await run('stage', 'make', 'mono');
		const id3 = path.basename(third).split('-').pop() ?? '';
		repo(path.join(third, 'modules', 'new'), {'n.txt': 'n\n'});
		const fourth = path.basename(await run('stage', 'make', 'mono')).split('-').pop();
		const list = await run('stage', 'list', 'mono');
		assert.match(list, new RegExp(`^mono  ${id}  ${first}  applied$`, 'm'));
		assert.match(list, new RegExp(`^mono  ${id2} .* 2 changed files not applied$`, 'm'));
		assert.match(list, new RegExp(`^mono  ${id3} .* cannot tell what changed: it has new repositories: modules/new$`, 'm'));
		assert.match(list, new RegExp(`^mono  ${fourth} .* no changes$`, 'm'));

		const before = readFileSync(path.join(box.dataDir, STATE_FILE), 'utf8');
		await assert.rejects(run('finish'), new RegExp(`Changes would be lost. The work session goes on.\n  stage ${id2} of mono: 2 changed files not applied\n  stage ${id3} of mono: cannot tell`));
		await assert.rejects(run('stage', 'remove', 'mono', id ?? '', id2), /Nothing was removed/);
		assert.equal(readFileSync(path.join(box.dataDir, STATE_FILE), 'utf8'), before);
		assert.ok(existsSync(first) && existsSync(second));
		await run('stage', 'remove', 'mono', id2, '--force');
		writeFileSync(path.join(first, 'a.txt'), 'changed again\n');
		assert.match(await run('stage', 'list'), new RegExp(`^mono  ${id} .* 2 changed files not applied$`, 'm'));
		assert.match(await run('finish', '--force'), /3 stages removed/);
		assert.equal(await run('stage', 'list'), 'No stages');
	});
});

describe('plugin', () => {
	it('puts docs in the md hub next to its data dir and writes the state at load', async () => {
		assert.equal(layoutFor('/data/project').md, '/data/md/projects');
		assert.equal(layoutFor('/data/project').workplace, '/workplace');
		const dataDir = path.join(box.root, 'other', 'project');
		const commands = await createPlugin({workplace: layout.workplace, stage: layout.stage})({dataDir, log: noopLog, events: {emit() {}, on: () => () => {}}});
		assert.deepEqual(commands.map(c => c.name), ['project', 'diff']);
		const written = JSON.parse(readFileSync(path.join(dataDir, STATE_FILE), 'utf8'));
		assert.deepEqual(written, {v: 1, workplace: layout.workplace, stage: layout.stage, md: path.join(box.root, 'other', 'md', 'projects'), session: null});
		assert.equal(typeof plugin, 'function');
	});
});

describe('project rules files', () => {
	const rulesIn = (data: string) => path.join(data, 'rules');
	const fileIn = (data: string, name: string) => path.join(rulesIn(data), `${name}.yenarules`);
	const fresh = path.join(box.root, 'fresh', 'project');

	it('the default template closes secrets and .hyena, closes git hooks and asks for git config', () => {
		assert.match(DEFAULT_RULES, /^\[deny read\]$/m);
		assert.match(DEFAULT_RULES, /^\.hyena\/$/m);
		assert.match(DEFAULT_RULES, /^\[deny write\]\n\*\*\/\.git\/hooks\/$/m);
		assert.match(DEFAULT_RULES, /^\[ask write\]\n\*\*\/\.git\/config$/m);
	});

	it('are created at plugin start for every workplace project, 0600 in a 0700 folder', async () => {
		await createPlugin(layout)({dataDir: fresh, log: noopLog, events: {emit() {}, on: () => () => {}}});
		for (const name of ['web', 'api']) {
			assert.equal(readFileSync(fileIn(fresh, name), 'utf8'), DEFAULT_RULES);
			assert.equal(lstatSync(fileIn(fresh, name)).mode & 0o777, 0o600);
		}
		assert.equal(lstatSync(rulesIn(fresh)).mode & 0o777, 0o700);
		assert.equal(existsSync(fileIn(fresh, 'notes')), false, 'docs-only projects have no workplace folder');
		assert.deepEqual(readdirSync(rulesIn(fresh)).filter(n => n.endsWith('.tmp')), []);
	});

	it('are never overwritten and are created for a project on isolate', async () => {
		const data = box.dataDir;
		repo(path.join(layout.workplace, 'late'), {'c.txt': 'c\n'});
		assert.equal(existsSync(fileIn(data, 'late')), false);
		await run('isolate', 'late');
		assert.equal(readFileSync(fileIn(data, 'late'), 'utf8'), DEFAULT_RULES);
		writeFileSync(fileIn(data, 'web'), '[deny read]\nmine\n');
		assert.equal(ensureProjectRules(data, layout), 0);
		assert.equal(readFileSync(fileIn(data, 'web'), 'utf8'), '[deny read]\nmine\n');
	});

	it('project rules is read-only: lists projects, shows a file, says when missing', async () => {
		assert.match(await run('rules'), /^ {2}web: rules file$/m);
		const out = await run('rules', 'web');
		assert.equal(out, `web: ${fileIn(box.dataDir, 'web')}\n[deny read]\nmine\n`);
		assert.equal(await run('rules', 'notes'), 'notes: no rules file');
		await assert.rejects(run('rules', '../x'), failure('invalid', /Invalid project name/));
		await assert.rejects(run('rules', 'a', 'b'), failure('usage', /Usage: project rules/));
	});

	it('sanitizes the file text it prints', async () => {
		writeFileSync(fileIn(box.dataDir, 'api'), '[deny read]\n\u001b[31mred\u001b[0m\n');
		assert.equal((await run('rules', 'api')).includes('\u001b'), false);
	});

	it('refuses a symlinked rules folder and never follows a symlinked file', () => {
		const other = path.join(box.root, 'elsewhere');
		mkdirSync(other, {recursive: true});
		const data = path.join(box.root, 'linked', 'project');
		mkdirSync(data, {recursive: true});
		symlinkSync(other, rulesIn(data));
		assert.throws(() => ensureProjectRules(data, layout), /not a real folder/);
		assert.deepEqual(readdirSync(other), []);
		rmSync(rulesIn(data));
		mkdirSync(rulesIn(data));
		symlinkSync(path.join(other, 'target'), fileIn(data, 'web'));
		assert.equal(ensureProjectRules(data, layout), 3, 'every project without a link gets a file');
		assert.equal(existsSync(path.join(other, 'target')), false);
	});
});
