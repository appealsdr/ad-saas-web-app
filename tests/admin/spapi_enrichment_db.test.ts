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

const listingSearch = (skus: string[]) => ({
	items: skus.map((sku) => ({
		sku, summaries: [{ marketplaceId: US, asin: `B0${sku.replace(/\W/g, '').padEnd(8, 'X').slice(0, 8)}`, itemName: `Item ${sku}`, status: [] }],
		issues: [{ code: '18027', message: 'Listing suppressed', severity: 'ERROR', categories: [], enforcements: { actions: [{ action: 'LISTING_SUPPRESSED' }] } }]
	})),
	pagination: {}
});

d('issue enrichment (db, Amazon stubbed)', () => {
	let storeId = '';
	let calls: string[] = [];
	let skus = ['SKU-A', 'SKU-B'];
	let restrictionsStatus = 200;

	function stub() {
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			const url = new URL(String(input));
			const path = url.pathname;
			calls.push(path);
			const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
			if (path === '/listings/2021-08-01/items/A1ENR') return ok(listingSearch(skus));
			if (path.startsWith('/listings/2021-08-01/items/A1ENR/')) {
				const sku = decodeURIComponent(path.split('/').pop() as string);
				return ok({ sku, summaries: [{ marketplaceId: US, asin: listingSearch([sku]).items[0].summaries[0].asin, itemName: `Lamp ${sku}`, status: ['DISCOVERABLE'] }], issues: [], offers: [{ marketplaceId: US, price: { currencyCode: 'USD', amount: '10.5' } }], fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 3 }] });
			}
			if (path.startsWith('/catalog/2022-04-01/items/')) return ok({ summaries: [{ marketplaceId: US, brand: 'Acme' }] });
			if (path === '/listings/2021-08-01/restrictions') {
				return restrictionsStatus === 200
					? ok({ restrictions: [{ marketplaceId: US, reasons: [{ reasonCode: 'APPROVAL_REQUIRED', message: 'Approval required.' }] }] })
					: ok({ errors: [{ code: 'Unauthorized', message: 'Access denied' }] }, restrictionsStatus);
			}
			if (path === '/sellers/v1/marketplaceParticipations') return ok({ payload: [] });
			if (path === '/finances/v0/financialEvents') return ok({ payload: { FinancialEvents: {} } });
			return ok({ errors: [{ code: 'NotFound', message: path }] }, 404);
		}));
	}
	const finding = async () => (await sql<{ id: string; status: string; evidence: { enrichment?: { lines: string[]; items: { sku: string; brand: string | null; restrictions: unknown[] | null }[]; unavailable: { status: number | null; section: string }[]; dataHash: string; forKey: string } } }[]>`
		SELECT id, status, evidence FROM spapi_issue_findings WHERE store_id = ${storeId} AND issue_type = 'BLOCKED_LISTING' AND status <> 'resolved'`)[0];

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: `001ENR${uniq()}` });
		const [s] = await sql<{ id: string }[]>`
			INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status, spapi_refresh_token, spapi_access_token, spapi_access_token_expires_at, spapi_connected_seller_id, spapi_connected_at)
			VALUES (${acct.id}, 'Enrich Store', 'US', 'A1ENR', 'connected', 'Atzr|refresh', 'Atza|access', now() + interval '1 hour', 'A1ENR', now() - interval '10 days') RETURNING id`;
		storeId = s.id;
		for (const [k, v] of Object.entries({ ...ENV, SPAPI_MONITOR_STORE_ALLOWLIST: storeId })) { saved[k] = process.env[k]; process.env[k] = v; }
		const snap = normalizePerformanceReport({ accountStatuses: [{ marketplaceId: US, status: 'NORMAL' }], performanceMetrics: [{ marketplaceId: US, accountHealthRating: { ahrStatus: 'GREAT', ahrScore: 700 } }] }, { capturedAt: new Date(), reportId: 'r' });
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data) VALUES (${storeId}, 'performance', ${sql.json(snap as never)})`;
	});
	afterEach(() => vi.unstubAllGlobals());
	afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

	it('collects listing, catalog and restriction detail for a blocked listing and says so in the history', async () => {
		calls = []; stub();
		const r = await runMonitorJob('spapi-issue-scan', null);
		expect(r.status).toBe('succeeded');
		expect(r.stats.enrichments_collected).toBe(1);
		const f = await finding();
		expect(f.evidence.enrichment?.items.map((i) => i.sku)).toEqual(['SKU-A', 'SKU-B']);
		expect(f.evidence.enrichment?.items[0]).toMatchObject({ brand: 'Acme' });
		expect(f.evidence.enrichment?.items[0].restrictions).toHaveLength(1);
		expect(f.evidence.enrichment?.lines.join('\n')).toContain('Restriction APPROVAL_REQUIRED');
		expect(calls.filter((c) => c.includes('/restrictions'))).toHaveLength(2);
		const events = await sql<{ event_type: string; actor: string; source_ref: { operations: string[] } }[]>`SELECT event_type, actor, source_ref FROM spapi_issue_events WHERE finding_id = ${f.id} ORDER BY occurred_at`;
		expect(events.map((e) => e.event_type)).toEqual(['detected', 'enriched']);
		expect(events[1].source_ref.operations).toEqual(expect.arrayContaining(['getListingsItem', 'getCatalogItem', 'getListingsRestrictions']));
		const [snap] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM spapi_snapshots WHERE store_id = ${storeId} AND kind = 'enrichment_listing'`;
		expect(snap.n).toBe(1);
	});

	it('does not look again while nothing changed, and keeps the detail through re-detection', async () => {
		calls = []; stub();
		await runMonitorJob('spapi-issue-scan', null);
		expect(calls.some((c) => c.includes('/restrictions') || c.includes('/catalog/') || /items\/A1ENR\/.+/.test(c))).toBe(false);
		const f = await finding();
		expect(f.evidence.enrichment?.items).toHaveLength(2);
	});

	it('looks again when the SKU list changes', async () => {
		skus = ['SKU-A', 'SKU-B', 'SKU-C']; calls = []; stub();
		await runMonitorJob('spapi-issue-scan', null);
		const f = await finding();
		expect(f.evidence.enrichment?.items.map((i) => i.sku)).toEqual(['SKU-A', 'SKU-B', 'SKU-C']);
		const kinds = (await sql<{ event_type: string }[]>`SELECT event_type FROM spapi_issue_events WHERE finding_id = ${f.id} ORDER BY occurred_at`).map((e) => e.event_type);
		expect(kinds.filter((k) => k === 'enriched')).toHaveLength(2);
	});

	it('a missing role is recorded as "not available", asked once per issue, and never stops the scan', async () => {
		skus = ['SKU-D', 'SKU-E', 'SKU-F']; restrictionsStatus = 403; calls = []; stub();
		const r = await runMonitorJob('spapi-issue-scan', null);
		expect(r.status).toBe('succeeded');
		expect(calls.filter((c) => c.includes('/restrictions'))).toHaveLength(1); // 403 once, then not again for this issue
		const f = await finding();
		expect(f.evidence.enrichment?.unavailable.some((u) => u.status === 403 && u.section === 'restrictions')).toBe(true);
		expect(f.evidence.enrichment?.items[0].restrictions).toBeNull();
		expect(f.evidence.enrichment?.lines.join('\n')).toContain('Amazon denied access');
	});

	it('can be switched off', async () => {
		skus = ['SKU-G']; restrictionsStatus = 200; calls = []; stub();
		process.env.SPAPI_MONITOR_ENRICH = 'false';
		try {
			await runMonitorJob('spapi-issue-scan', null);
			expect(calls.some((c) => /items\/A1ENR\/.+/.test(c))).toBe(false);
		} finally { delete process.env.SPAPI_MONITOR_ENRICH; }
	});
});
