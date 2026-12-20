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
const money = (CurrencyAmount: number) => ({ CurrencyAmount, CurrencyCode: 'USD' });
const claim = (id: string, market = 'Amazon.com') => ({ AmazonOrderId: id, PostedDate: new Date().toISOString(), MarketplaceName: market, ShipmentItemAdjustmentList: [{ ItemChargeAdjustmentList: [{ ChargeAmount: money(-25) }] }] });

d('claim and chargeback enrichment (db, Amazon stubbed)', () => {
	let storeId = '';
	let calls: string[] = [];
	let claims = [claim('111-1'), claim('222-2', 'Amazon.ca')];
	let ordersStatus = 200;

	function stub() {
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			const path = new URL(String(input)).pathname;
			calls.push(path);
			const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
			if (path === '/finances/v0/financialEvents') return ok({ payload: { FinancialEvents: { GuaranteeClaimEventList: claims } } });
			if (/^\/finances\/v0\/orders\/.+\/financialEvents$/.test(path)) {
				const id = path.split('/')[4];
				return ok({ payload: { FinancialEvents: { GuaranteeClaimEventList: [{ ...claim(id) }], ShipmentEventList: [{ AmazonOrderId: id, PostedDate: '2026-11-01T00:00:00Z', ShipmentItemList: [{ ItemChargeList: [{ ChargeAmount: money(30) }] }] }] } } });
			}
			if (/^\/orders\/v0\/orders\/[^/]+$/.test(path)) return ordersStatus === 200 ? ok({ payload: { AmazonOrderId: path.split('/').pop(), OrderStatus: 'Shipped', FulfillmentChannel: 'MFN', BuyerInfo: { BuyerEmail: 'secret@buyer.test' } } }) : ok({ errors: [{ code: 'Unauthorized', message: 'denied' }] }, ordersStatus);
			if (/\/orderItems$/.test(path)) return ok({ payload: { OrderItems: [{ ASIN: 'B0ABCDEFGH', SellerSKU: 'SKU-1', Title: 'Desk lamp', QuantityOrdered: 1 }] } });
			if (path === '/listings/2021-08-01/items/A1ORD') return ok({ items: [], pagination: {} });
			if (path === '/sellers/v1/marketplaceParticipations') return ok({ payload: [] });
			return ok({ errors: [{ code: 'NotFound', message: path }] }, 404);
		}));
	}
	const finding = async (type = 'AZ_CLAIMS') => (await sql<{ id: string; evidence: { enrichment?: { items: { orderId: string; money: { net: number | null } | null; order: { status: string } | null; products: unknown[] | null }[]; unavailable: { status: number | null; section: string }[]; lines: string[] } } }[]>`
		SELECT id, evidence FROM spapi_issue_findings WHERE store_id = ${storeId} AND issue_type = ${type} AND status <> 'resolved'`)[0];

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: `001ORD${uniq()}` });
		const [s] = await sql<{ id: string }[]>`
			INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status, spapi_refresh_token, spapi_access_token, spapi_access_token_expires_at, spapi_connected_seller_id, spapi_connected_at)
			VALUES (${acct.id}, 'Orders Store', 'US', 'A1ORD', 'connected', 'Atzr|refresh', 'Atza|access', now() + interval '1 hour', 'A1ORD', now() - interval '10 days') RETURNING id`;
		storeId = s.id;
		for (const [k, v] of Object.entries({ ...ENV, SPAPI_MONITOR_STORE_ALLOWLIST: storeId })) { saved[k] = process.env[k]; process.env[k] = v; }
		const snap = normalizePerformanceReport({ accountStatuses: [{ marketplaceId: US, status: 'NORMAL' }], performanceMetrics: [{ marketplaceId: US, accountHealthRating: { ahrStatus: 'GREAT', ahrScore: 700 } }] }, { capturedAt: new Date(), reportId: 'r' });
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data) VALUES (${storeId}, 'performance', ${sql.json(snap as never)})`;
		// The claims clock is already running (a first check only starts it).
		await sql`INSERT INTO store_amazon_health (store_id, cursors) VALUES (${storeId}, ${sql.json({ finances_posted_after: new Date(Date.now() - 2 * 86_400_000).toISOString() })})`;
	});
	afterEach(() => vi.unstubAllGlobals());
	afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

	it('collects the money trail, order facts and products for US orders only, and keeps no buyer data', async () => {
		calls = []; stub();
		const r = await runMonitorJob('spapi-issue-scan', null);
		expect(r.status).toBe('succeeded');
		const f = await finding();
		expect(f.evidence.enrichment?.items.map((i) => i.orderId)).toEqual(['111-1']); // the Amazon.ca claim is outside the focus
		expect(f.evidence.enrichment?.items[0]).toMatchObject({ order: { status: 'Shipped' } });
		expect(f.evidence.enrichment?.items[0].money?.net).toBe(5);
		expect(f.evidence.enrichment?.items[0].products).toHaveLength(1);
		expect(f.evidence.enrichment?.lines.join('\n')).toContain('A-to-z claim: -25.00 USD');
		expect(calls.some((c) => c.includes('222-2'))).toBe(false);
		expect(JSON.stringify(f.evidence)).not.toContain('secret@buyer.test');
		const kinds = (await sql<{ event_type: string }[]>`SELECT event_type FROM spapi_issue_events WHERE finding_id = ${f.id} ORDER BY occurred_at`).map((e) => e.event_type);
		expect(kinds).toEqual(['detected', 'enriched']);
		const snaps = await sql<{ data: string }[]>`SELECT data::text FROM spapi_snapshots WHERE store_id = ${storeId} AND kind = 'enrichment_orders'`;
		expect(snaps.length).toBeGreaterThan(0);
		expect(snaps.map((x) => x.data).join()).not.toContain('secret@buyer.test'); // raw order answers are never stored
		expect(snaps.map((x) => x.data).join()).toContain('111-1:money');
	});

	it('looks up only the new order when another claim arrives, and reuses the earlier ones', async () => {
		claims = [claim('333-3')]; calls = []; stub();
		await runMonitorJob('spapi-issue-scan', null);
		const f = await finding();
		expect(f.evidence.enrichment?.items.map((i) => i.orderId)).toEqual(['111-1', '333-3']);
		expect(calls.filter((c) => c.includes('111-1'))).toHaveLength(0);
		expect(calls.filter((c) => c.includes('333-3')).length).toBeGreaterThan(0);
	});

	it('a missing Orders role is recorded once and the money trail is still kept', async () => {
		claims = [claim('444-4'), claim('555-5')]; ordersStatus = 403; calls = []; stub();
		const r = await runMonitorJob('spapi-issue-scan', null);
		expect(r.status).toBe('succeeded');
		expect(calls.filter((c) => /^\/orders\/v0\/orders\/[^/]+$/.test(c))).toHaveLength(1);
		const f = await finding();
		expect(f.evidence.enrichment?.unavailable.some((u) => u.status === 403 && u.section === 'order')).toBe(true);
		const fresh = f.evidence.enrichment?.items.filter((i) => ['444-4', '555-5'].includes(i.orderId)) ?? [];
		expect(fresh).toHaveLength(2);
		expect(fresh.every((i) => i.money !== null && i.order === null)).toBe(true);
	});
});
