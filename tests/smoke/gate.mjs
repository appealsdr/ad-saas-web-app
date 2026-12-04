#!/usr/bin/env node
/**
 * Everything to run before pushing (levels 1 and 2 of docs/test-plan.md), in one command:
 *
 *   npm run test:local
 *
 * Type check → unit and database tests → build and smoke test. Stops at the first failing step.
 */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { startPostgres } from './lib/postgres.mjs';

const root = join(import.meta.dirname, '..', '..');
const run = (cmd, args, env = process.env) => execFileSync(cmd, args, { cwd: root, env, stdio: 'inherit' });
// Ctrl-C stops the running step; this process stays alive long enough to remove the temporary database.
process.on('SIGINT', () => {});

const steps = [
	['Type check', () => run('npm', ['run', 'check', '--', '--threshold', 'error'])],
	['Unit and database tests', async () => {
		// Without TEST_PG_URL vitest silently skips the database tests, so always provide one.
		const pg = await startPostgres();
		try { run('npm', ['test'], { ...process.env, TEST_PG_URL: pg.url, PSQL_BIN: pg.psql }); }
		finally { pg.stop(); }
	}],
	['Build and smoke test', () => run(process.execPath, ['tests/smoke/run.mjs'])]
];

for (const [name, step] of steps) {
	console.log(`\n━━ ${name} ━━`);
	try {
		await step();
	} catch (e) {
		console.error(`\n✗ ${name} failed${e.status === undefined ? `: ${e.message}` : ''}. Nothing after it was run.`);
		process.exit(1);
	}
}
console.log('\n✓ All local checks passed.');
