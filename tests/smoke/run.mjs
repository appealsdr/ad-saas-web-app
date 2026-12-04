#!/usr/bin/env node
/**
 * Local smoke test (level 2 of docs/test-plan.md).
 *
 *   npm run test:smoke                 build, then run
 *   npm run test:smoke -- --no-build   reuse the existing ./build
 *
 * Starts a throwaway database, a stand-in Salesforce and the BUILT app, then drives the customer happy
 * path over real HTTP. Needs no .env, no credentials and no network. Exit code 0 only if every case passes.
 */
import { spawn, execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { generateSync } from 'otplib';
import { startPostgres } from './lib/postgres.mjs';
import { startFakeSalesforce } from './lib/fake-salesforce.mjs';
import { createClient } from './lib/http.mjs';
import { freePort } from './lib/ports.mjs';
import { cases } from './cases.mjs';

const root = join(import.meta.dirname, '..', '..');
const reportDir = join(import.meta.dirname, 'report');
const cleanups = [];
let cleaning;
const cleanup = () => (cleaning ??= (async () => {
	for (const fn of cleanups.reverse()) { try { await fn(); } catch (e) { console.error('cleanup:', e.message); } }
})());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => cleanup().finally(() => process.exit(130)));

const hashPassword = (pw) => {
	const salt = randomBytes(16);
	return `scrypt$16384$8$1$${salt.toString('hex')}$${scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}`;
};

async function setup() {
	if (!process.argv.includes('--no-build')) {
		console.log('Building the app…');
		try {
			// Build output (including the Svelte warnings) is only shown when the build fails.
			execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 });
		} catch (e) {
			throw new Error(`Build failed.\n${e.stdout}\n${e.stderr}`);
		}
	}

	console.log('Preparing a throwaway database…');
	const pg = await startPostgres();
	cleanups.push(() => pg.stop());
	const dbName = `smoke_${Date.now()}`;
	const admin = postgres(pg.url, { max: 1, onnotice: () => {} });
	await admin.unsafe(`CREATE DATABASE ${dbName}`);
	cleanups.push(async () => {
		await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
		await admin.end();
	});
	const dbUrl = new URL(pg.url);
	dbUrl.pathname = `/${dbName}`;
	const sql = postgres(dbUrl.toString(), { max: 2, onnotice: () => {} });
	cleanups.push(() => sql.end({ timeout: 2 }));
	const migrations = readdirSync(join(root, 'db/migrations')).filter((f) => f.endsWith('.sql')).sort();
	for (const f of migrations) {
		try { await sql.unsafe(readFileSync(join(root, 'db/migrations', f), 'utf8')); }
		catch (e) { throw new Error(`Migration ${f} failed: ${e.message}`); }
	}

	const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const sfClient = { clientId: 'smoke-client-id', username: 'smoke@example.test' };
	const salesforce = await startFakeSalesforce({ publicKey, ...sfClient });
	cleanups.push(() => salesforce.stop());

	console.log('Starting the app…');
	const port = await freePort();
	const base = `http://localhost:${port}`;
	const home = mkdtempSync(join(tmpdir(), 'smoke-home-'));
	cleanups.push(() => rmSync(home, { recursive: true, force: true }));
	// A clean environment: nothing from your shell or .env reaches the app. HOME is empty so the AWS SDK
	// cannot pick up ~/.aws credentials.
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		NODE_ENV: 'production',
		HOST: 'localhost',
		PORT: String(port),
		ORIGIN: base,
		DATABASE_URL: dbUrl.toString(),
		ADMIN_MFA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
		SFDC_LOGIN_URL: salesforce.url,
		SFDC_CLIENT_ID: sfClient.clientId,
		SFDC_USERNAME: sfClient.username,
		SFDC_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
		STRIPE_SECRET_KEY: 'sk_test_smoke_placeholder',
		STRIPE_WEBHOOK_SECRET: 'whsec_smoke_placeholder',
		AWS_EC2_METADATA_DISABLED: 'true'
	};
	const guard = pathToFileURL(join(import.meta.dirname, 'lib', 'network-guard.mjs')).href;
	const server = spawn(process.execPath, ['--import', guard, 'build'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
	const app = { log: '' };
	server.stdout.on('data', (d) => (app.log += d));
	server.stderr.on('data', (d) => (app.log += d));
	cleanups.push(() => server.kill('SIGKILL'));

	for (let i = 0; ; i++) {
		if (server.exitCode !== null || i === 100) throw new Error(`The app did not start.\n${app.log}`);
		try { await fetch(`${base}/login`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
	}

	return { sql, salesforce, base, app, hashPassword, generateTotp: (secret) => generateSync({ secret, strategy: 'totp' }), client: () => createClient(base) };
}

class Skip extends Error {}

async function main() {
	const started = Date.now();
	const results = [];
	let ctx;
	try {
		ctx = await setup();
		const passed = new Set();
		let area = '';
		for (const c of cases) {
			if (c.area !== area) console.log(`\n${(area = c.area)}`);
			const t0 = Date.now();
			let status = 'PASS';
			let detail = '';
			try {
				const missing = (c.needs ?? []).filter((id) => !passed.has(id));
				if (missing.length) throw new Skip(`needs ${missing.join(', ')}`);
				await c.run(ctx);
				passed.add(c.id);
			} catch (e) {
				status = e instanceof Skip ? 'SKIP' : 'FAIL';
				detail = e.message;
			}
			results.push({ id: c.id, area: c.area, title: c.title, status, detail, ms: Date.now() - t0 });
			console.log(`  ${{ PASS: '✓', FAIL: '✗', SKIP: '-' }[status]} ${c.id}  ${c.title}${detail ? `\n      ${detail}` : ''}`);
		}
	} finally {
		await cleanup();
	}

	const count = (s) => results.filter((r) => r.status === s).length;
	const summary = { passed: count('PASS'), failed: count('FAIL'), skipped: count('SKIP'), seconds: Math.round((Date.now() - started) / 1000) };
	const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).toString().trim(); } catch { return 'unknown'; } })();
	mkdirSync(reportDir, { recursive: true });
	writeFileSync(join(reportDir, 'smoke.json'), JSON.stringify({ commit, at: new Date().toISOString(), summary, results }, null, 2));
	const cell = (s) => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
	writeFileSync(join(reportDir, 'smoke.md'), [
		'# Local smoke report', '', `Commit \`${commit}\` · ${new Date().toISOString()} · **${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped** in ${summary.seconds}s`, '',
		'| ID | Case | Result | Detail |', '|---|---|---|---|', ...results.map((r) => `| ${r.id} | ${cell(r.title)} | ${r.status} | ${cell(r.detail)} |`), ''
	].join('\n'));
	if (summary.failed) {
		writeFileSync(join(reportDir, 'server.log'), ctx.app.log);
		console.log(`\n--- app log (last 25 lines; full log in tests/smoke/report/server.log) ---\n${ctx.app.log.split('\n').slice(-25).join('\n')}`);
	}
	console.log(`\n${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped in ${summary.seconds}s\nReport: tests/smoke/report/smoke.md`);
	process.exit(summary.failed || summary.skipped ? 1 : 0);
}

main().catch(async (e) => {
	console.error(`\nSmoke test could not run: ${e.message}`);
	await cleanup();
	process.exit(2);
});
