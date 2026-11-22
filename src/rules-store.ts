import {chmodSync, closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import {listProjects} from './projects.js';
import {RULES_DIR, rulesFileFor} from './public.js';
import type {Layout} from './state.js';

export const DEFAULT_RULES = `# Rules for the assistant in this project (format: /data/md/architecture/claude/rules-files.md). Only the user edits this file.
[deny read]
.yena/
.hyena/
.env*
!.env.example
!.env.sample
!.env.template
*.pem
*.key
*.p12
*.pfx
id_rsa*
id_dsa*
id_ecdsa*
id_ed25519*
!*.pub
.netrc
.npmrc
secrets/
credentials.json

[deny write]
**/.git/hooks/

[ask write]
**/.git/config
`;

export const RULES_MAX_BYTES = 64 * 1024;

const lstatOrUndefined = (p: string): ReturnType<typeof lstatSync> | undefined => {
	try {
		return lstatSync(p);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
};

function ensureRulesDir(dataDir: string): string {
	const dir = path.join(dataDir, RULES_DIR);
	const info = lstatOrUndefined(dir);
	if (info === undefined) {
		mkdirSync(dir, {recursive: true, mode: 0o700});
	} else if (!info.isDirectory()) {
		throw new Error('The rules folder is not a real folder');
	}
	chmodSync(dir, 0o700);
	return dir;
}

function writeNew(file: string, text: string): boolean {
	const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
	const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
	try {
		writeSync(fd, text);
	} finally {
		closeSync(fd);
	}
	try {
		linkSync(tmp, file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	} finally {
		unlinkSync(tmp);
	}
}

export function ensureProjectRules(dataDir: string, layout: Layout, log?: Logger): number {
	const dir = ensureRulesDir(dataDir);
	let created = 0;
	let refused = 0;
	for (const project of listProjects(layout)) {
		if (!project.files) continue;
		const file = rulesFileFor(dataDir, project.name);
		if (path.dirname(file) !== dir) throw new Error('The rules folder is not where the project data expects it');
		if (lstatOrUndefined(file) !== undefined) continue;
		try {
			if (writeNew(file, DEFAULT_RULES)) created += 1;
		} catch {
			refused += 1;
		}
	}
	if (created > 0 || refused > 0) log?.info('project rules ensured', {created, refused});
	return created;
}

export type RulesRead = {file: string; state: 'missing' | 'not-a-file' | 'too-large' | 'ok'; text?: string};

export function readProjectRules(dataDir: string, name: string): RulesRead {
	const file = rulesFileFor(dataDir, name);
	const info = lstatOrUndefined(file);
	if (info === undefined) return {file, state: 'missing'};
	if (!info.isFile()) return {file, state: 'not-a-file'};
	if (info.size > RULES_MAX_BYTES) return {file, state: 'too-large'};
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const buf = Buffer.alloc(Number(info.size));
		let at = 0;
		while (at < buf.length) {
			const n = readSync(fd, buf, at, buf.length - at, at);
			if (n === 0) break;
			at += n;
		}
		return {file, state: 'ok', text: buf.subarray(0, at).toString('utf8')};
	} finally {
		closeSync(fd);
	}
}
