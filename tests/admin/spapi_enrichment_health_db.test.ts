import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount, uniq } from '../setup/db';
import { runMonitorJob } from '$lib/server/amazon_monitor';
import { normalizePerformanceReport } from '$lib/server/amazon_monitor/performance';

const d = describe.skipIf(!hasDb);
const US = 'ATVPDKIKX0DER';
const ENV: Record<string, string> = {
	SPAPI_APP_ID: 'amzn1.sellerapps.app.test', SPAPI_LWA_CLIENT_ID: 'amzn1.application-oa2-client.test', SPAPI_LWA_CLIENT_SECRET: 'secret',
	SPAPI_REDIRECT_URI: 'https://app.test/auth/spapi/callback', SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_ENRICH_DELAY_MS: '0'
};
const saved: Record<string, string | undefined> = {};

d('account health enrichment (db)', () => {
	let storeId = '';
	let calls: string[] = [];
	const report = (status: string, ahr: number) => normalizePerformanceReport({
		accountStatuses: [{ marketplaceId: US, status }],
		performanceMetrics: [{ marketplaceId: US, accountHealthRating: { ahrStatus: status === 'NORMAL' ? 'GOOD' : 'AT_RISK', ahrScore: ahr }, lateShipmentRate: { rate: 0.09, status: 'BAD', targetValue: 0.04, targetCondition: 'LESS_THAN', orderCount: 100, lateShipmentCount: 9 } }]
	}, { capturedAt: new Date(), reportId: 'r' });
	const finding = async () => (await sql<{ id: string; evidence: { enrichment?: { lines: string[]; statusChanges: { previous: string | null; current: string }[]; badMetrics: { metric: string }[] } } }[]>`
		SELECT id, evidence FROM spapi_issue_findings WHERE store_id = ${storeId} AND issue_type = 'ACCOUNT_AT_RISK' AND status <> 'resolved'`)[0];

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: `001HLT${uniq()}` });
		const [s] = await sql<{ id: string }[]>`
			INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status, spapi_refresh_token, spapi_access_token, spapi_access_token_expires_at, spapi_connected_seller_id, spapi_connected_at)
			VALUES (${acct.id}, 'Health Store', 'US', 'A1HLT', 'connected', 'Atzr|refresh', 'Atza|access', now() + interval '1 hour', 'A1HLT', now() - interval '10 days') RETURNING id`;
		storeId = s.id;
		for (const [k, v] of Object.entries({ ...ENV, SPAPI_MONITOR_STORE_ALLOWLIST: storeId })) { saved[k] = process.env[k]; process.env[k] = v; }
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data, captured_at) VALUES (${storeId}, 'performance', ${sql.json(report('NORMAL', 650) as never)}, now() - interval '5 days')`;
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data) VALUES (${storeId}, 'performance', ${sql.json(report('AT_RISK', 150) as never)})`;
		await sql`INSERT INTO spapi_notifications (notification_id, notification_type, seller_id, store_id, event_time, payload)
			VALUES (${'n-' + uniq()}, 'ACCOUNT_STATUS_CHANGED', 'A1HLT', ${storeId}, now() - interval '1 hour', ${sql.json({ accountStatusChangedNotification: { previousAccountStatus: 'NORMAL', currentAccountStatus: 'AT_RISK' } } as never)})`;
	});
	afterEach(() => vi.unstubAllGlobals());
	afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

	it('explains how the account got to at risk, from saved data and without any Amazon call for it', async () => {
		calls = [];
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			calls.push(new URL(String(input)).pathname);
			return new Response(JSON.stringify({ payload: [], items: [], pagination: {} }), { status: 200 });
		}));
		const r = await runMonitorJob('spapi-issue-scan', null);
		expect(r.status).toBe('succeeded');
		const f = await finding();
		expect(f.evidence.enrichment?.badMetrics.map((b) => b.metric)).toEqual(['Late shipment rate']);
		expect(f.evidence.enrichment?.statusChanges[0]).toMatchObject({ previous: 'NORMAL', current: 'AT_RISK' });
		expect(f.evidence.enrichment?.lines.join('\n')).toContain('Rating moved 650 → 150');
		expect(calls.some((c) => /orders|finances|catalog/.test(c))).toBe(false);
		const kinds = (await sql<{ event_type: string }[]>`SELECT event_type FROM spapi_issue_events WHERE finding_id = ${f.id} ORDER BY occurred_at`).map((e) => e.event_type);
		expect(kinds).toEqual(['detected', 'enriched']);
	});

	it('does nothing again until a new report or status change arrives', async () => {
		await runMonitorJob('spapi-issue-scan', null);
		const f = await finding();
		const kinds = (await sql<{ event_type: string }[]>`SELECT event_type FROM spapi_issue_events WHERE finding_id = ${f.id}`).map((e) => e.event_type);
		expect(kinds.filter((k) => k === 'enriched')).toHaveLength(1);
	});
});
