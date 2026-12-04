import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount } from '../setup/db';
import { acquireLease, releaseLease } from '$lib/server/amazon_monitor/jobs';
import { onStoreConnected, runMonitorJob } from '$lib/server/amazon_monitor';
import { runManualCheck } from '$lib/server/amazon_monitor/manual';
import { listMonitorStores, storeMonitorDetail } from '$lib/server/amazon_monitor/admin-view';
import { normalizePerformanceReport } from '$lib/server/amazon_monitor/performance';

const d = describe.skipIf(!hasDb);
const US = 'ATVPDKIKX0DER';

const ENV: Record<string, string> = {
	SPAPI_APP_ID: 'amzn1.sellerapps.app.test',
	SPAPI_LWA_CLIENT_ID: 'amzn1.application-oa2-client.test',
	SPAPI_LWA_CLIENT_SECRET: 'secret',
	SPAPI_REDIRECT_URI: 'https://app.test/auth/spapi/callback',
	SPAPI_MONITOR_ENABLED: 'true'
	// DRY_RUN stays at its default (true): nothing may reach Salesforce in these tests.
};
const saved: Record<string, string | undefined> = {};

function report(status: string, ahr: number, odrMfn: number) {
	return {
		accountStatuses: [{ marketplaceId: US, status }],
		performanceMetrics: [{
			marketplaceId: US,
			accountHealthRating: { ahrStatus: 'GREAT', ahrScore: ahr },
			orderDefectRate: { mfn: { rate: odrMfn, status: odrMfn >= 0.01 ? 'BAD' : 'GOOD', targetValue: 0.01, orderCount: 200 } },
			lateShipmentRate: { rate: 0.06, status: 'BAD', targetValue: 0.04, targetCondition: 'LESS_THAN', orderCount: 200, lateShipmentCount: 12 }
		}]
	};
}

type Route = (url: URL, init?: RequestInit) => unknown;
function stubAmazon(routes: Record<string, Route>) {
	const seen: string[] = [];
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		seen.push(`${init?.method ?? 'GET'} ${url.pathname}`);
		for (const [prefix, handler] of Object.entries(routes)) {
			if (url.href.includes(prefix)) {
				const out = handler(url, init) as { __status?: number } | undefined;
				const status = out?.__status ?? 200;
				return new Response(JSON.stringify(out ?? {}), { status });
			}
		}
		return new Response(JSON.stringify({ errors: [{ code: 'NotFound', message: url.pathname }] }), { status: 404 });
	}));
	return seen;
}

d('amazon monitor (db)', () => {
	let storeId = '';
	let accountId = '';

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: '001TEST' });
		const [s] = await sql<{ id: string }[]>`
			INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status, spapi_refresh_token, spapi_access_token,
			                    spapi_access_token_expires_at, spapi_connected_seller_id, spapi_connected_at, sfdc_store_id)
			VALUES (${acct.id}, 'Monitor Test Store', 'US', 'A1SELLER', 'connected', 'Atzr|refresh', 'Atza|access',
			        now() + interval '1 hour', 'A1SELLER', now() - interval '10 days', 'a0XTEST')
			RETURNING id`;
		storeId = s.id;
		accountId = acct.id;
		for (const [k, v] of Object.entries({ ...ENV, SPAPI_MONITOR_STORE_ALLOWLIST: storeId })) {
			saved[k] = process.env[k];
			process.env[k] = v;
		}
		// Two fresh reports on file → the scan uses them instead of requesting a new one.
		for (const [at, r] of [['2026-11-19T06:00:00Z', report('NORMAL', 320, 0.004)], [new Date().toISOString(), report('NORMAL', 300, 0.015)]] as const) {
			const snap = normalizePerformanceReport(r, { capturedAt: new Date(at), reportId: `r-${at}` });
			await sql`INSERT INTO spapi_snapshots (store_id, kind, data, captured_at) VALUES (${storeId}, 'performance', ${sql.json(snap as never)}, ${new Date(at)})`;
		}
		await sql`
			INSERT INTO spapi_notifications (notification_id, notification_type, store_id, event_time, payload)
			VALUES ('n-at-risk', 'ACCOUNT_STATUS_CHANGED', ${storeId}, now(),
			        ${sql.json({ accountStatusChangeNotification: { previousAccountStatus: 'NORMAL', currentAccountStatus: 'AT_RISK' } })})`;
	});

	afterEach(() => vi.unstubAllGlobals());

	afterAll(async () => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	it('lease lock admits one holder until released', async () => {
		const a = await acquireLease('test-job', 60_000);
		expect(a).toBeTruthy();
		expect(await acquireLease('test-job', 60_000)).toBeNull();
		await releaseLease('test-job', a!);
		expect(await acquireLease('test-job', 60_000)).toBeTruthy();
	});

	it('is skipped entirely when the master switch is off', async () => {
		process.env.SPAPI_MONITOR_ENABLED = 'false';
		try {
			const r = await runMonitorJob('spapi-issue-scan', null);
			expect(r).toMatchObject({ status: 'skipped', reason: 'SPAPI_MONITOR_ENABLED is off' });
		} finally {
			process.env.SPAPI_MONITOR_ENABLED = 'true';
		}
	});

	it('hourly scan (dry run) records findings once, opens nothing, and re-runs idempotently', async () => {
		const listing = {
			items: [{
				sku: 'SKU-1', summaries: [{ marketplaceId: US, asin: 'B0TEST', itemName: 'Lamp', status: [] }],
				issues: [{ code: '18027', message: 'Listing suppressed', severity: 'ERROR', categories: [], enforcements: { actions: [{ action: 'LISTING_SUPPRESSED' }] } }]
			}],
			pagination: {}
		};
		const routes = {
			'/listings/2021-08-01/items/': () => listing,
			'/sellers/v1/marketplaceParticipations': () => ({ payload: [] })
		};
		const seen = stubAmazon(routes);
		const r1 = await runMonitorJob('spapi-issue-scan', null);
		expect(r1.status).toBe('succeeded');
		expect(r1.dryRun).toBe(true);
		expect(seen.some((s) => s.includes('/finances/'))).toBe(false); // first run = finance baseline, no history import
		expect(seen.some((s) => s.startsWith('POST /reports/'))).toBe(false); // fresh report on file

		const rows = await sql<{ issue_type: string; status: string; occurrences: number; sfdc_case_id: string | null }[]>`
			SELECT issue_type, status, occurrences, sfdc_case_id FROM spapi_issue_findings WHERE store_id = ${storeId} ORDER BY issue_type`;
		const byType = Object.fromEntries(rows.map((r) => [r.issue_type, r]));
		expect(byType.ACCOUNT_AT_RISK.status).toBe('open');
		expect(byType.BLOCKED_LISTING.status).toBe('open');
		expect(byType.ODR.status).toBe('open');
		expect(byType.LSR.status).toBe('open');
		expect(rows.every((r) => r.sfdc_case_id === null)).toBe(true);
		expect(Number(r1.stats.cases_would_create)).toBeGreaterThanOrEqual(4);

		const [health] = await sql<{ account_status: string; ahr_score: number; cursors: Record<string, string> }[]>`
			SELECT account_status, ahr_score, cursors FROM store_amazon_health WHERE store_id = ${storeId}`;
		expect(health).toMatchObject({ account_status: 'AT_RISK', ahr_score: 300 });
		expect(health.cursors.finances_posted_after).toBeTruthy();
		const [pending] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM spapi_notifications WHERE store_id = ${storeId} AND processed_at IS NULL`;
		expect(pending.n).toBe(0);

		// Second run: same signals → same findings, counted again, no duplicates.
		stubAmazon({ ...routes, '/finances/v0/financialEvents': () => ({ payload: { FinancialEvents: {} } }) });
		const r2 = await runMonitorJob('spapi-issue-scan', null);
		expect(r2.status).toBe('succeeded');
		const again = await sql<{ issue_type: string; occurrences: number }[]>`
			SELECT issue_type, occurrences FROM spapi_issue_findings WHERE store_id = ${storeId} AND status <> 'resolved'`;
		expect(again.length).toBe(rows.length);
		expect(again.find((r) => r.issue_type === 'ODR')!.occurrences).toBe(2);
	});

	it('a newer NORMAL notification resolves the at-risk finding', async () => {
		await sql`
			INSERT INTO spapi_notifications (notification_id, notification_type, store_id, event_time, payload)
			VALUES ('n-normal', 'ACCOUNT_STATUS_CHANGED', ${storeId}, now() + interval '1 minute',
			        ${sql.json({ accountStatusChangeNotification: { previousAccountStatus: 'AT_RISK', currentAccountStatus: 'NORMAL' } })})`;
		stubAmazon({
			'/listings/2021-08-01/items/': () => ({ items: [], pagination: {} }),
			'/sellers/v1/marketplaceParticipations': () => ({ payload: [] }),
			'/finances/v0/financialEvents': () => ({ payload: { FinancialEvents: {} } })
		});
		await runMonitorJob('spapi-issue-scan', null);
		const [atRisk] = await sql<{ status: string }[]>`
			SELECT status FROM spapi_issue_findings WHERE store_id = ${storeId} AND issue_type = 'ACCOUNT_AT_RISK' ORDER BY created_at DESC LIMIT 1`;
		expect(atRisk.status).toBe('resolved');
		const [blocked] = await sql<{ status: string }[]>`
			SELECT status FROM spapi_issue_findings WHERE store_id = ${storeId} AND issue_type = 'BLOCKED_LISTING' ORDER BY created_at DESC LIMIT 1`;
		expect(blocked.status).toBe('resolved'); // listing scan returned no enforced SKUs
	});

	it('daily check: a revoked grant marks the store lost (dry run leaves stores.spapi_status alone)', async () => {
		stubAmazon({ 'api.amazon.com/auth/o2/token': () => ({ __status: 400, error: 'invalid_grant', error_description: 'The request has an invalid grant parameter : refresh_token' }) });
		const r = await runMonitorJob('spapi-connection-check', null);
		expect(r.status).toBe('succeeded');
		const [h] = await sql<{ spapi_health: string; spapi_error_code: string }[]>`SELECT spapi_health, spapi_error_code FROM store_amazon_health WHERE store_id = ${storeId}`;
		expect(h).toMatchObject({ spapi_health: 'lost', spapi_error_code: 'invalid_grant' });
		const events = await sql<{ event: string }[]>`SELECT event FROM spapi_connection_events WHERE store_id = ${storeId} AND channel = 'spapi'`;
		expect(events.map((e) => e.event)).toContain('lost');
		const [s] = await sql<{ spapi_status: string }[]>`SELECT spapi_status FROM stores WHERE id = ${storeId}`;
		expect(s.spapi_status).toBe('connected');

		// The hourly scan now skips the store instead of hammering a dead grant.
		const scan = await runMonitorJob('spapi-issue-scan', null);
		expect(scan.stats.stores_skipped_lost).toBe(1);
	});

	it('daily check: our own bad credentials abort the run instead of flagging stores', async () => {
		await sql`UPDATE store_amazon_health SET spapi_health = 'healthy', spapi_failure_count = 0 WHERE store_id = ${storeId}`;
		stubAmazon({ 'api.amazon.com/auth/o2/token': () => ({ __status: 401, error: 'invalid_client' }) });
		const r = await runMonitorJob('spapi-connection-check', null);
		expect(r.status).toBe('failed');
		expect(r.reason).toMatch(/configuration error/);
		const [h] = await sql<{ spapi_health: string }[]>`SELECT spapi_health FROM store_amazon_health WHERE store_id = ${storeId}`;
		expect(h.spapi_health).toBe('healthy');
	});

	const storeRow = async () => (await sql`SELECT spapi_status, spapi_last_error, spapi_access_token, spapi_access_token_expires_at, updated_at FROM stores WHERE id = ${storeId}`)[0];
	const amazonOk = () => stubAmazon({
		'api.amazon.com/auth/o2/token': () => ({ access_token: 'Atza|new-secret-token', token_type: 'bearer', expires_in: 3600 }),
		'/sellers/v1/marketplaceParticipations': () => ({ payload: [] }),
		'/listings/2021-08-01/items/': () => ({ items: [], pagination: {} }),
		'/finances/v0/financialEvents': () => ({ payload: { FinancialEvents: {} } })
	});

	it('admin-only mode with dry run OFF still changes nothing a customer can see', async () => {
		Object.assign(process.env, { SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_SYNC_SALESFORCE: 'true' });
		try {
			const before = await storeRow();
			stubAmazon({ 'api.amazon.com/auth/o2/token': () => ({ __status: 400, error: 'invalid_grant' }) });
			await runMonitorJob('spapi-connection-check', null);
			expect(await storeRow()).toEqual(before);

			await sql`UPDATE store_amazon_health SET spapi_health = 'healthy', spapi_failure_count = 0 WHERE store_id = ${storeId}`;
			const seen = amazonOk();
			await runMonitorJob('spapi-connection-check', null);
			const scan = await runMonitorJob('spapi-issue-scan', null);
			await onStoreConnected(storeId);
			expect(await storeRow()).toEqual(before);
			expect(Number(scan.stats.cases_would_create)).toBeGreaterThan(0);
			expect(scan.stats.cases_created).toBeUndefined();
			expect(seen.some((x) => x.includes('/services/'))).toBe(false); // no Salesforce traffic
		} finally {
			delete process.env.SPAPI_MONITOR_DRY_RUN;
			delete process.env.SPAPI_MONITOR_CREATE_CASES;
			delete process.env.SPAPI_MONITOR_SYNC_SALESFORCE;
		}
	});

	it('manual check works with scheduling off, records steps, calls and changes, and leaves the store alone', async () => {
		process.env.SPAPI_MONITOR_ENABLED = 'false';
		try {
			await sql`UPDATE store_amazon_health SET spapi_health = 'lost' WHERE store_id = ${storeId}`;
			const before = await storeRow();
			amazonOk();
			const r = await runManualCheck({ accountId, storeId, requestedBy: 'staff@example.test' });
			expect(r).toMatchObject({ ok: true, status: 'succeeded' });
			expect(await storeRow()).toEqual(before);

			const detail = await storeMonitorDetail(storeId);
			const run = detail.runs[0];
			expect(run.requested_by).toBe('staff@example.test');
			expect(run.dry_run).toBe(true);
			expect(run.trace!.steps.map((x) => x.step)).toEqual(expect.arrayContaining(['Start', 'Connection', 'Listings', 'Marketplaces', 'Findings', 'Done']));
			expect(run.trace!.calls.map((x) => x.operation)).toEqual(expect.arrayContaining(['lwaRefreshToken', 'getMarketplaceParticipations']));
			expect(detail.changes.some((c) => c.area === 'connection' && c.old_value === 'lost' && c.new_value === 'healthy')).toBe(true);
			expect(JSON.stringify(detail)).not.toMatch(/Atza\||Atzr\|/);
			expect((await listMonitorStores(accountId))[0]).toMatchObject({ id: storeId, spapi_health: 'healthy', checkable: true });
		} finally {
			process.env.SPAPI_MONITOR_ENABLED = 'true';
		}
	});

	it('manual check refuses a store that belongs to another account', async () => {
		const other = await makeAccount();
		const seen = amazonOk();
		const r = await runManualCheck({ accountId: other.id, storeId, requestedBy: 'staff@example.test' });
		expect(r.ok).toBe(false);
		expect(seen).toEqual([]);
	});
});
