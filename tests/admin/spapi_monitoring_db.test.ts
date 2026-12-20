import { describe, it, expect, beforeAll } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount, uniq } from '../setup/db';
import { flushApiUsage, traceCall } from '$lib/server/amazon_monitor/trace';
import { monitoringData } from '$lib/server/amazon_monitor/monitoring-admin';

const d = describe.skipIf(!hasDb);

d('monitoring page data (db)', () => {
	let storeId = '';
	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: `001MON${uniq()}` });
		storeId = (await sql<{ id: string }[]>`INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status) VALUES (${acct.id}, 'Mon Store', 'US', 'A1MON', 'connected') RETURNING id`)[0].id;
	});

	it('saves counted calls by hour, operation and outcome, and adds to them on the next save', async () => {
		const op = `unit.op.${uniq()}`;
		for (const status of [200, 200, 429, 403, null]) traceCall({ operation: op, method: 'GET', path: '/x', status, ms: 100, error: null });
		await flushApiUsage();
		traceCall({ operation: op, method: 'GET', path: '/x', status: 200, ms: 300, error: null });
		await flushApiUsage();
		const rows = await sql<{ status_class: string; calls: number; max_ms: number }[]>`SELECT status_class, calls, max_ms FROM spapi_api_usage WHERE operation = ${op} ORDER BY status_class`;
		expect(Object.fromEntries(rows.map((r) => [r.status_class, r.calls]))).toEqual({ '2xx': 3, '429': 1, auth: 1, network: 1 });
		expect(rows.find((r) => r.status_class === '2xx')?.max_ms).toBe(300);
		const m = await monitoringData();
		const u = m.usage.byOperation.find((o) => o.operation === op);
		expect(u).toMatchObject({ calls: 6, errors: 3, throttled: 1, auth: 1 });
		expect(m.usage.totalCalls24h).toBeGreaterThanOrEqual(6);
		expect(m.usage.byHour.length).toBeGreaterThan(0);
	});

	it('reports job state: late when nothing succeeded recently, on time after a success', async () => {
		await sql`DELETE FROM job_runs WHERE job = 'spn-drain' AND store_id IS NULL`;
		expect((await monitoringData()).jobs.find((j) => j.job === 'spn-drain')?.state).toBe('never');
		await sql`INSERT INTO job_runs (job, status, started_at, finished_at) VALUES ('spn-drain', 'succeeded', now() - interval '3 hours', now() - interval '3 hours')`;
		expect((await monitoringData()).jobs.find((j) => j.job === 'spn-drain')?.state).toBe('late'); // expected every 15 min
		await sql`INSERT INTO job_runs (job, status, started_at, finished_at, stats) VALUES ('spn-drain', 'succeeded', now() - interval '2 minutes', now() - interval '1 minute', ${sql.json({ stores_scanned: 4, enrichment_errors: 2 })})`;
		const m = await monitoringData();
		const j = m.jobs.find((x) => x.job === 'spn-drain');
		expect(j?.state).toBe('ok');
		expect(j?.runs24h).toBeGreaterThanOrEqual(2);
		expect(m.runStats24h.stores_scanned).toBeGreaterThanOrEqual(4);
	});

	it('flags stores that lost their connection or were not scanned, and redacts error text', async () => {
		await sql`INSERT INTO store_amazon_health (store_id, spapi_health, spapi_failure_count, spapi_error_code, spapi_error) VALUES (${storeId}, 'lost', 5, 'invalid_grant', 'authorization revoked') ON CONFLICT (store_id) DO UPDATE SET spapi_health = 'lost', spapi_error_code = 'invalid_grant'`;
		await sql`INSERT INTO error_log (source, operation, error_message) VALUES ('amazon_monitor.test', 'probe', 'failed with Atza|SECRETTOKENVALUE1234567890 in text')`;
		const m = await monitoringData();
		expect(m.stores.problems.some((p) => p.store_id === storeId && p.health === 'lost')).toBe(true);
		expect(m.stores.lost).toBeGreaterThanOrEqual(1);
		expect(m.errors.recent.some((e) => e.operation === 'probe')).toBe(true);
		expect(JSON.stringify(m.errors.recent)).not.toContain('SECRETTOKENVALUE');
		await sql`DELETE FROM error_log WHERE source = 'amazon_monitor.test'`;
	});

	it('counts how issues are being handled', async () => {
		const [f] = await sql<{ id: string }[]>`
			INSERT INTO spapi_issue_findings (store_id, issue_type, subject_key, severity, confidence, status, title, evidence, sources, sfdc_case_id, case_created_at, sf_case_closed, sf_case_closed_at)
			VALUES (${storeId}, 'ODR', ${`US:mon${uniq()}`}, 'high', 'high', 'case_created', 'ODR', ${sql.json({ items: [] })}, ${['REPORT_SELLER_PERFORMANCE']}, '500MON', now() - interval '2 days', true, now() - interval '1 day') RETURNING id`;
		const m = await monitoringData();
		expect(m.handling.closedButActive).toBeGreaterThanOrEqual(1);
		expect(m.handling.withCase).toBeGreaterThanOrEqual(1);
		expect(m.handling.avgHoursCaseOpen).not.toBeNull();
		await sql`DELETE FROM spapi_issue_findings WHERE id = ${f.id}`;
	});
});
