import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount } from '../setup/db';
import { runMonitorJob } from '$lib/server/amazon_monitor';
import { issueDetail, issueOverview, listIssues, parseIssueFilters } from '$lib/server/amazon_monitor/issue-admin';
import { normalizePerformanceReport } from '$lib/server/amazon_monitor/performance';

const d = describe.skipIf(!hasDb);
const US = 'ATVPDKIKX0DER';
const CA = 'A2EUQ1WTGCTBG2';

const ENV: Record<string, string> = {
	SPAPI_APP_ID: 'amzn1.sellerapps.app.test',
	SPAPI_LWA_CLIENT_ID: 'amzn1.application-oa2-client.test',
	SPAPI_LWA_CLIENT_SECRET: 'secret',
	SPAPI_REDIRECT_URI: 'https://app.test/auth/spapi/callback',
	SPAPI_MONITOR_ENABLED: 'true'
};
const saved: Record<string, string | undefined> = {};

const report = (marketplaceId: string, odr: number) => ({
	accountStatuses: [{ marketplaceId, status: 'NORMAL' }],
	performanceMetrics: [{
		marketplaceId,
		accountHealthRating: { ahrStatus: 'GREAT', ahrScore: 320 },
		orderDefectRate: { mfn: { rate: odr, status: odr >= 0.01 ? 'BAD' : 'GOOD', targetValue: 0.01, orderCount: 200 } }
	}]
});

function stubAmazon(routes: Record<string, () => unknown>) {
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
		const url = String(input);
		for (const [prefix, handler] of Object.entries(routes)) if (url.includes(prefix)) return new Response(JSON.stringify(handler()), { status: 200 });
		return new Response(JSON.stringify({ errors: [{ code: 'NotFound', message: url }] }), { status: 404 });
	}));
}
const quiet = {
	'/listings/2021-08-01/items/': () => ({ items: [], pagination: {} }),
	'/sellers/v1/marketplaceParticipations': () => ({ payload: [] }),
	'/finances/v0/financialEvents': () => ({ payload: { FinancialEvents: {} } })
};

d('spapi issue history and admin read model (db)', () => {
	let storeId = '';

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: '001EVT' });
		const [s] = await sql<{ id: string }[]>`
			INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status, spapi_refresh_token, spapi_access_token,
			                    spapi_access_token_expires_at, spapi_connected_seller_id, spapi_connected_at)
			VALUES (${acct.id}, 'Events Store', 'US;CA', 'A1EVT', 'connected', 'Atzr|refresh', 'Atza|access',
			        now() + interval '1 hour', 'A1EVT', now() - interval '10 days')
			RETURNING id`;
		storeId = s.id;
		for (const [k, v] of Object.entries({ ...ENV, SPAPI_MONITOR_STORE_ALLOWLIST: storeId })) {
			saved[k] = process.env[k];
			process.env[k] = v;
		}
		// Reports for the US (breaching ODR) and for Canada (also breaching): only the US may produce an issue.
		const both = { accountStatuses: [{ marketplaceId: US, status: 'NORMAL' }, { marketplaceId: CA, status: 'NORMAL' }], performanceMetrics: [report(US, 0.015).performanceMetrics[0], report(CA, 0.02).performanceMetrics[0]] };
		for (const at of [new Date(Date.now() - 86_400_000), new Date()]) {
			const snap = normalizePerformanceReport(both, { capturedAt: at, reportId: `r-${at.getTime()}` });
			await sql`INSERT INTO spapi_snapshots (store_id, kind, data, captured_at) VALUES (${storeId}, 'performance', ${sql.json(snap as never)}, ${at})`;
		}
	});
	afterEach(() => vi.unstubAllGlobals());
	afterAll(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	it('only the focus marketplace (US) produces issues, each with a "detected" event that says why', async () => {
		stubAmazon(quiet);
		const r = await runMonitorJob('spapi-issue-scan', null);
		expect(r.status).toBe('succeeded');
		const findings = await sql<{ id: string; subject_key: string; issue_type: string }[]>`SELECT id, subject_key, issue_type FROM spapi_issue_findings WHERE store_id = ${storeId}`;
		expect(findings.length).toBeGreaterThan(0);
		expect(findings.every((f) => !f.subject_key.includes(CA))).toBe(true);
		const odr = findings.find((f) => f.issue_type === 'ODR')!;
		const events = await sql<{ event_type: string; actor: string; reason: { rule: string; detail: string } | null; source_ref: { sources: string[]; jobRunId?: string } | null }[]>`
			SELECT event_type, actor, reason, source_ref FROM spapi_issue_events WHERE finding_id = ${odr.id}`;
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ event_type: 'detected', actor: 'scan' });
		expect(events[0].reason?.rule).toBe('odr_above_target');
		expect(events[0].source_ref?.sources).toContain('REPORT_SELLER_PERFORMANCE');
		expect(events[0].source_ref?.jobRunId).toBe(r.runId);
	});

	it('a second sighting with nothing new writes no extra event', async () => {
		const before = (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM spapi_issue_events WHERE store_id = ${storeId}`)[0].n;
		stubAmazon(quiet);
		await runMonitorJob('spapi-issue-scan', null);
		const after = (await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM spapi_issue_events WHERE store_id = ${storeId}`)[0].n;
		expect(after).toBe(before);
	});

	it('the admin read model lists, filters and explains an issue', async () => {
		const o = await issueOverview();
		expect(o.waiting).toBeGreaterThan(0);
		expect(o.synced).toBe(0);

		const list = await listIssues(parseIssueFilters(new URLSearchParams({ store: storeId, type: 'ODR' })));
		expect(list.rows).toHaveLength(1);
		expect(list.rows[0]).toMatchObject({ store_name: 'Events Store', type_label: 'ODR (Order Defect Rate)', sfdc_case_id: null });
		expect((await listIssues(parseIssueFilters(new URLSearchParams({ store: storeId, synced: 'yes' })))).rows).toHaveLength(0);

		const detail = await issueDetail(list.rows[0].id);
		expect(detail?.events.map((e) => e.event_type)).toEqual(['detected']);
		expect(detail?.reference.mainLink.url).toMatch(/^https:\/\/sellercentral\.amazon\.com\//);
		expect(detail?.reference.steps.length).toBeGreaterThan(0);
		expect(await issueDetail('not-a-uuid')).toBeNull();
	});

	it('a condition that clears writes a "resolved" event with the reason', async () => {
		const fresh = normalizePerformanceReport(report(US, 0.002), { capturedAt: new Date(Date.now() + 60_000), reportId: 'r-good' });
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data, captured_at) VALUES (${storeId}, 'performance', ${sql.json(fresh as never)}, ${new Date(Date.now() + 60_000)})`;
		stubAmazon(quiet);
		await runMonitorJob('spapi-issue-scan', null);
		const [odr] = await sql<{ id: string; status: string }[]>`SELECT id, status FROM spapi_issue_findings WHERE store_id = ${storeId} AND issue_type = 'ODR'`;
		expect(odr.status).toBe('resolved');
		const events = await sql<{ event_type: string; reason: { rule: string } | null }[]>`SELECT event_type, reason FROM spapi_issue_events WHERE finding_id = ${odr.id} ORDER BY occurred_at`;
		expect(events.map((e) => e.event_type)).toEqual(['detected', 'resolved']);
		expect(events[1].reason?.rule).toBe('no_longer_reported');
	});
});
