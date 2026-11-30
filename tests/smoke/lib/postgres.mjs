/**
 * A Postgres server for tests, never the application's own database.
 *
 *  - TEST_PG_URL set (CI service container, or your own local server): use it. Loopback hosts only.
 *  - otherwise: start a temporary private cluster with `initdb`, and delete it afterwards.
 *
 * DATABASE_URL and .env are deliberately ignored.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { freePort } from './ports.mjs';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Directory holding initdb / pg_ctl / psql, or null. */
export function findPgBin() {
	const candidates = [process.env.PG_BIN, ...(process.env.PATH ?? '').split(delimiter)];
	for (const prefix of ['/opt/homebrew/opt', '/usr/local/opt']) {
		for (const v of [17, 16, 15, 14]) candidates.push(`${prefix}/postgresql@${v}/bin`);
	}
	if (existsSync('/usr/lib/postgresql')) {
		for (const v of readdirSync('/usr/lib/postgresql').sort().reverse()) candidates.push(`/usr/lib/postgresql/${v}/bin`);
	}
	return candidates.find((dir) => dir && existsSync(join(dir, 'initdb')) && existsSync(join(dir, 'pg_ctl'))) ?? null;
}

/** Returns { url, psql, stop() }. `url` is a superuser connection to a maintenance database. */
export async function startPostgres() {
	const bin = findPgBin();
	const psql = process.env.PSQL_BIN ?? (bin ? join(bin, 'psql') : 'psql');

	const given = process.env.TEST_PG_URL;
	if (given) {
		const host = new URL(given).hostname;
		if (!LOOPBACK.has(host)) {
			throw new Error(`TEST_PG_URL points at "${host}". Tests create and drop databases, so only a local server is allowed.`);
		}
		return { url: given, psql, stop() {} };
	}

	if (!bin) {
		throw new Error('PostgreSQL not found. Install it (brew install postgresql@16), or set PG_BIN, or set TEST_PG_URL to a local server.');
	}

	const dir = mkdtempSync(join(tmpdir(), 'smoke-pg-'));
	const data = join(dir, 'data');
	const log = join(dir, 'postgres.log');
	// macOS refuses to start the server without a valid locale.
	const env = { ...process.env, LC_ALL: process.env.LC_ALL || 'en_US.UTF-8' };
	const run = (cmd, args) => execFileSync(join(bin, cmd), args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
	const port = await freePort();

	let running = false;
	const stop = () => {
		if (running) {
			try { run('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop']); } catch { /* already gone */ }
			running = false;
		}
		rmSync(dir, { recursive: true, force: true });
	};
	try {
		run('initdb', ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8']);
		run('pg_ctl', ['-D', data, '-l', log, '-o', `-p ${port} -c listen_addresses=127.0.0.1 -k ''`, '-w', 'start']);
		running = true;
	} catch (e) {
		stop();
		throw new Error(`Could not start a temporary Postgres: ${e.stderr?.toString() || e.message}`);
	}
	return { url: `postgresql://postgres@127.0.0.1:${port}/postgres`, psql, stop };
}
