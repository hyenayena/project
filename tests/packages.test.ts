import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {createProjectCommand} from '../src/commands.js';
import {context, noopLog, repo, sandbox} from './helpers.js';

const box = sandbox('packages');
after(box.cleanup);
const {layout} = box;
const web = path.join(layout.workplace, 'web');
// The one dependency is a folder of the project, so npm needs no network.
repo(web, {
	'.gitignore': 'node_modules\n',
	'package.json': JSON.stringify({name: 'web', version: '1.0.0', dependencies: {dep: 'file:dep-1.0.0.tgz'}}),
	'pkgs/own/index.js': 'module.exports = "project";\n',
	'dep/package.json': JSON.stringify({name: 'dep', version: '1.0.0', main: 'i.js'}),
	'dep/i.js': 'module.exports = 1;\n',
});
const npm = (cwd: string, ...args: string[]): void => void execFileSync('npm', [...args, '--offline', '--no-audit', '--no-fund', '--silent'], {cwd, env: {...process.env, npm_config_cache: path.join(box.root, 'npm-cache'), npm_config_update_notifier: 'false'}});
npm(path.join(web, 'dep'), 'pack', '--pack-destination', web);
npm(web, 'install');
const modules = path.join(web, 'node_modules');
for (const f of ['@scope/a', '.cache']) mkdirSync(path.join(modules, f), {recursive: true});
writeFileSync(path.join(modules, '@scope/a/index.js'), 'module.exports = "scoped";\n');
symlinkSync('../pkgs/own', path.join(modules, 'own'));
const project = createProjectCommand({layout, dataDir: box.dataDir, log: noopLog});
const run = async (...args: string[]): Promise<string> => {
	const {printed, ctx} = context();
	await project.run(args, ctx);
	return printed.join('\n');
};
const load = (dir: string, name: string): string => execFileSync('node', ['-p', `require(${JSON.stringify(name)})`], {cwd: dir, encoding: 'utf8'}).trim();

describe('packages of a copy', () => {
	it('link to the project\'s, one by one, without its notes and caches; a workspace package is the copy\'s own', async () => {
		await run('isolate', 'web');
		const stage = await run('stage', 'make', 'web');
		const tree = (await run('worktree', 'add', 'web', 'w')).split('\n')[0]!;
		// Uncommitted files are in a stage only.
		for (const dir of [stage, tree]) {
			assert.ok(lstatSync(path.join(dir, 'node_modules', '@scope')).isDirectory());
			assert.deepEqual(readdirSync(path.join(dir, 'node_modules')).filter(f => f.startsWith('.') && f !== '.bin'), []);
			assert.deepEqual([load(dir, 'dep'), load(dir, '@scope/a')], ['1', 'scoped']);
			writeFileSync(path.join(dir, 'pkgs/own/index.js'), 'module.exports = "copy";\n');
			assert.equal(load(dir, 'own'), 'copy');
		}
		assert.equal(load(web, 'own'), 'project');
	});

	it('installing and cleaning in a copy leaves the project\'s packages alone', async () => {
		const stage = await run('stage', 'make', 'web');
		npm(stage, 'ci');
		assert.ok(existsSync(path.join(stage, 'node_modules', 'dep', 'i.js')));
		assert.ok(!lstatSync(path.join(stage, 'node_modules', 'dep')).isSymbolicLink(), 'npm put its own there');
		assert.deepEqual([load(web, 'dep'), load(web, '@scope/a'), load(web, 'own')], ['1', 'scoped', 'project']);
		npm(stage, 'uninstall', 'dep');
		assert.ok(existsSync(path.join(modules, 'dep', 'i.js')));
		assert.match(readFileSync(path.join(web, 'package.json'), 'utf8'), /"dep"/);
	});
});
