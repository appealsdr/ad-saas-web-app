/**
 * Collects extra Amazon detail for issues the scan found (read-only calls).
 * Today: blocked listings. Runs after the scan recorded its findings, only for
 * issues that are new, whose SKU list changed or whose detail is older than
 * the limit, and never past the run's time budget. A missing role (HTTP 403) or
 * any other failure is recorded as "not available" and never stops the scan.
 */
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import { marketplaceIdToCode } from '../spapi_reports';
import type { JobContext, MonitoredStore } from './jobs';
import { SpapiError, getCatalogItem, getListingsItem, getListingsRestrictions, getOrder, getOrderItems, listFinancialEventsByOrderId } from './spapi-client';
import { buildOrderEnrichment, orderInFocus, parseOrder, parseOrderFinances, parseOrderItems, type EnrichedOrder, type OrderEnrichment } from './enrichment-orders';
import { buildBlockedListingEnrichment, needsEnrichment, parseCatalog, parseListing, parseRestrictions, type EnrichedListing, type Unavailable } from './enrichment';
import { HEALTH_ISSUE_TYPES, buildHealthEnrichment, healthKey, type StatusChange } from './enrichment-health';
import { readAccountStatusChange } from './spn-types';
import type { PerformanceSnapshot } from './performance';
import { recordIssueEvents } from './issue-events';
import { traceStep } from './trace';

const SNAPSHOT_KIND = 'enrichment_listing';
const MAX_RAW_BYTES = 400_000;
const STOP_WHEN_MS_LEFT = 8_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Section = Unavailable['section'];

export async function enrichStoreIssues(ctx: JobContext, store: MonitoredStore, token: string, focusIds: ReadonlySet<string>): Promise<void> {
	if (!ctx.cfg.enrichIssues || !store.sellerId) return;
	type Row = { id: string; issue_type: string; subject_key: string; evidence: { items?: { key: string; sku?: string; asin?: string | null; orderId?: string | null; marketplace?: string | null }[]; enrichment?: { dataHash?: string; enrichedAt?: string; items?: EnrichedOrder[] } } };
	const rows = await sql<Row[]>`
		SELECT id, issue_type, subject_key, evidence FROM spapi_issue_findings
		WHERE store_id = ${store.id} AND issue_type IN ('BLOCKED_LISTING', 'AZ_CLAIMS', 'CHARGEBACK', 'ACCOUNT_AT_RISK', 'SUSPENDED_ACCOUNT', 'FBA_ACCOUNT_SUSPENSION', 'FBM_ACCOUNT_SUSPENSION') AND status NOT IN ('resolved', 'suppressed')
	`;
	for (const row of rows) {
		if (HEALTH_ISSUE_TYPES.has(row.issue_type)) {
			await enrichAccountHealth(ctx, store, focusIds, row);
			continue;
		}
		if (row.issue_type !== 'BLOCKED_LISTING') {
			await enrichClaimOrders(ctx, store, token, row);
			continue;
		}
		if (!focusIds.has(row.subject_key)) continue;
		const all = (row.evidence.items ?? []).filter((i): i is { key: string; sku: string; asin?: string | null } => typeof i.sku === 'string' && !!i.sku);
		if (all.length === 0) continue;
		if (!needsEnrichment(row.evidence.enrichment, all.map((i) => i.sku), new Date(), ctx.cfg.enrichmentMaxAgeHours)) continue;
		if (ctx.timeLeft() < STOP_WHEN_MS_LEFT) {
			ctx.bump('enrichment_skipped_time');
			break;
		}
		try {
			await enrichBlockedListing(ctx, store, token, row.id, row.subject_key, all, row.evidence.enrichment?.dataHash ?? null);
		} catch (e) {
			const d = describeError(e);
			ctx.bump('enrichment_errors');
			traceStep('Enrichment', 'error', d.errorMessage);
			await logError({ source: 'amazon_monitor.enrichment', operation: 'enrich_blocked_listing', severity: 'warn', accountId: store.accountId, errorMessage: d.errorMessage, stack: d.stack, context: { findingId: row.id } });
		}
	}
}

async function enrichBlockedListing(
	ctx: JobContext, store: MonitoredStore, token: string, findingId: string, marketplaceId: string,
	all: { key: string; sku: string; asin?: string | null }[], previousHash: string | null
): Promise<void> {
	const sellerId = store.sellerId as string;
	const picked = all.slice(0, ctx.cfg.enrichmentMaxSkus);
	const unavailable: Unavailable[] = [];
	const dead = new Map<Section, number | null>(); // a section that failed with 403: do not ask again for this issue
	const catalogCache = new Map<string, ReturnType<typeof parseCatalog> | null>();
	const restrictionCache = new Map<string, EnrichedListing['restrictions']>();
	const items: EnrichedListing[] = [];
	const raw: Record<string, { listing?: unknown; catalog?: unknown; restrictions?: unknown }> = {};
	const operations = new Set<string>();

	async function attempt<T>(section: Section, subject: string, call: () => Promise<unknown>, parse: (r: unknown) => T): Promise<{ value: T | null; raw: unknown }> {
		if (dead.has(section)) return { value: null, raw: undefined };
		try {
			const r = await call();
			return { value: parse(r), raw: r };
		} catch (e) {
			const status = e instanceof SpapiError ? e.status : null;
			unavailable.push({ section, status, message: e instanceof Error ? e.message.slice(0, 200) : String(e), subject });
			if (status === 403 || status === 401) dead.set(section, status);
			return { value: null, raw: undefined };
		}
	}

	let stoppedEarly = false;
	for (const item of picked) {
		if (ctx.timeLeft() < STOP_WHEN_MS_LEFT) {
			stoppedEarly = true;
			break;
		}
		raw[item.sku] = {};
		operations.add('getListingsItem');
		const listing = await attempt('listing', item.sku, () => getListingsItem(token, sellerId, item.sku, marketplaceId), (r) => parseListing(r, marketplaceId));
		raw[item.sku].listing = listing.raw;
		const asin = listing.value?.asin ?? item.asin ?? null;

		let catalog: ReturnType<typeof parseCatalog> | null = null;
		if (asin) {
			if (!catalogCache.has(asin)) {
				operations.add('getCatalogItem');
				const c = await attempt('catalog', asin, () => getCatalogItem(token, asin, marketplaceId), (r) => parseCatalog(r, marketplaceId));
				catalogCache.set(asin, c.value);
				raw[item.sku].catalog = c.raw;
			}
			catalog = catalogCache.get(asin) ?? null;
			if (!restrictionCache.has(asin)) {
				operations.add('getListingsRestrictions');
				const r = await attempt('restrictions', asin, () => getListingsRestrictions(token, asin, sellerId, marketplaceId), parseRestrictions);
				restrictionCache.set(asin, r.value);
				raw[item.sku].restrictions = r.raw;
			}
		}
		items.push({
			sku: item.sku, asin,
			title: listing.value?.title ?? catalog?.title ?? null, brand: catalog?.brand ?? null, productType: listing.value?.productType ?? null,
			status: listing.value?.status ?? [], price: listing.value?.price ?? null, fulfillment: listing.value?.fulfillment ?? [],
			issues: listing.value?.issues ?? [], imageUrl: listing.value?.imageUrl ?? catalog?.imageUrl ?? null, salesRank: catalog?.salesRank ?? null,
			restrictions: asin ? (restrictionCache.get(asin) ?? null) : null
		});
		if (ctx.cfg.enrichmentDelayMs > 0) await sleep(ctx.cfg.enrichmentDelayMs);
	}
	for (const [section, status] of dead) if (status) traceStep('Enrichment', 'warn', `${section}: Amazon answered HTTP ${status}; the app role for it is probably not granted.`);
	if (items.length === 0) return;

	const enrichment = buildBlockedListingEnrichment({
		marketplaceId, marketplaceCode: marketplaceIdToCode(marketplaceId) ?? marketplaceId, itemsTotal: all.length,
		skus: all.map((i) => i.sku), items, unavailable, now: new Date()
	});
	await sql`UPDATE spapi_issue_findings SET evidence = jsonb_set(evidence, '{enrichment}', ${sql.json(enrichment as unknown as Parameters<typeof sql.json>[0])}) WHERE id = ${findingId}`;
	const rawText = JSON.stringify(raw);
	await sql`
		INSERT INTO spapi_snapshots (store_id, kind, data, source_ref)
		VALUES (${store.id}, ${SNAPSHOT_KIND}, ${sql.json({ findingId, marketplaceId, raw: rawText.length <= MAX_RAW_BYTES ? raw : { truncated: true, bytes: rawText.length } } as never)}, ${findingId})`;
	ctx.bump('enrichments_collected');
	traceStep('Enrichment', unavailable.length ? 'warn' : 'ok', `Collected detail for ${items.length} SKU(s)${stoppedEarly ? ' (stopped early: out of time)' : ''}${unavailable.length ? `; ${unavailable.length} call(s) not available` : ''}.`);

	if (enrichment.dataHash !== previousHash) {
		await recordIssueEvents([{
			findingId, storeId: store.id, type: 'enriched', actor: 'enrichment',
			after: { skus: items.length, of: all.length, unavailable: unavailable.length },
			reason: { rule: 'enrichment_blocked_listing', detail: `Collected listing, catalog and restriction details for ${items.length} of ${all.length} SKU(s).` },
			sourceRef: { sources: ['LISTINGS_ITEMS', 'CATALOG_ITEMS', 'LISTINGS_RESTRICTIONS'], operations: [...operations], jobRunId: ctx.runId ?? null }
		}]);
	}
}

/** A-to-z claims and chargebacks: the money trail, order facts and products for the newest orders. */
async function enrichClaimOrders(
	ctx: JobContext, store: MonitoredStore, token: string,
	row: { id: string; issue_type: string; evidence: { items?: { orderId?: string | null; marketplace?: string | null }[]; enrichment?: { dataHash?: string; enrichedAt?: string; items?: EnrichedOrder[] } } }
): Promise<void> {
	const seen = new Set<string>();
	const all = (row.evidence.items ?? []).filter((i): i is { orderId: string; marketplace?: string | null } => {
		if (typeof i.orderId !== 'string' || !i.orderId || seen.has(i.orderId)) return false;
		seen.add(i.orderId);
		return orderInFocus(i.marketplace, ctx.cfg.focusMarketplaces);
	});
	if (all.length === 0) return;
	const orderIds = all.map((i) => i.orderId);
	if (!needsEnrichment(row.evidence.enrichment, orderIds, new Date(), ctx.cfg.enrichmentMaxAgeHours)) return;
	if (ctx.timeLeft() < STOP_WHEN_MS_LEFT) {
		ctx.bump('enrichment_skipped_time');
		return;
	}
	try {
		const picked = orderIds.slice(-ctx.cfg.enrichmentMaxOrders);
		const previous = row.evidence.enrichment;
		const fresh = previous?.enrichedAt && Date.now() - Date.parse(previous.enrichedAt) < ctx.cfg.enrichmentMaxAgeHours * 3_600_000;
		const known = new Map((fresh ? previous?.items ?? [] : []).map((o) => [o.orderId, o]));
		const unavailable: Unavailable[] = [];
		const dead = new Map<Unavailable['section'], number | null>();
		const items: EnrichedOrder[] = [];
		const raw: Record<string, unknown> = {};
		const operations = new Set<string>();

		async function attempt<T>(section: Unavailable['section'], subject: string, call: () => Promise<unknown>, parse: (r: unknown) => T): Promise<T | null> {
			if (dead.has(section)) return null;
			try {
				const r = await call();
				// Only the money trail is kept raw. Order and item answers can carry buyer data (email, address, gift text).
				if (section === 'money') raw[`${subject}:${section}`] = r;
				return parse(r);
			} catch (e) {
				const status = e instanceof SpapiError ? e.status : null;
				unavailable.push({ section, status, message: e instanceof Error ? e.message.slice(0, 200) : String(e), subject });
				if (status === 403 || status === 401) dead.set(section, status);
				return null;
			}
		}

		let stoppedEarly = false;
		for (const orderId of picked) {
			const reuse = known.get(orderId);
			if (reuse) {
				items.push(reuse);
				continue;
			}
			if (ctx.timeLeft() < STOP_WHEN_MS_LEFT) {
				stoppedEarly = true;
				break;
			}
			operations.add('listFinancialEventsByOrderId');
			const money = await attempt('money', orderId, () => listFinancialEventsByOrderId(token, orderId), (r) => parseOrderFinances(r, orderId));
			operations.add('getOrder');
			const order = await attempt('order', orderId, () => getOrder(token, orderId), parseOrder);
			operations.add('getOrderItems');
			const products = order || !dead.has('order') ? await attempt('products', orderId, () => getOrderItems(token, orderId), parseOrderItems) : null;
			items.push({ orderId, money, order, products });
			// The Orders API allows far fewer requests per second than the others.
			if (ctx.cfg.enrichmentDelayMs > 0) await sleep(ctx.cfg.enrichmentDelayMs * 2);
		}
		for (const [section, status] of dead) if (status) traceStep('Enrichment', 'warn', `${section}: Amazon answered HTTP ${status}; the app role for it is probably not granted.`);
		if (items.length === 0) return;

		const enrichment: OrderEnrichment = buildOrderEnrichment({ marketplaceCode: ctx.cfg.focusMarketplaces.join(','), orderIds, items, unavailable, now: new Date() });
		await sql`UPDATE spapi_issue_findings SET evidence = jsonb_set(evidence, '{enrichment}', ${sql.json(enrichment as unknown as Parameters<typeof sql.json>[0])}) WHERE id = ${row.id}`;
		const rawText = JSON.stringify(raw);
		if (Object.keys(raw).length) {
			await sql`
				INSERT INTO spapi_snapshots (store_id, kind, data, source_ref)
				VALUES (${store.id}, 'enrichment_orders', ${sql.json({ findingId: row.id, raw: rawText.length <= MAX_RAW_BYTES ? raw : { truncated: true, bytes: rawText.length } } as never)}, ${row.id})`;
		}
		ctx.bump('enrichments_collected');
		traceStep('Enrichment', unavailable.length ? 'warn' : 'ok', `Collected detail for ${items.length} order(s)${stoppedEarly ? ' (stopped early: out of time)' : ''}${unavailable.length ? `; ${unavailable.length} call(s) not available` : ''}.`);
		if (enrichment.dataHash !== (previous?.dataHash ?? null)) {
			await recordIssueEvents([{
				findingId: row.id, storeId: store.id, type: 'enriched', actor: 'enrichment',
				after: { orders: items.length, of: orderIds.length, unavailable: unavailable.length },
				reason: { rule: 'enrichment_claim_orders', detail: `Collected the money trail, order facts and products for ${items.length} of ${orderIds.length} order(s).` },
				sourceRef: { sources: ['FINANCES', 'ORDERS'], operations: [...operations], jobRunId: ctx.runId ?? null }
			}]);
		}
	} catch (e) {
		const d = describeError(e);
		ctx.bump('enrichment_errors');
		traceStep('Enrichment', 'error', d.errorMessage);
		await logError({ source: 'amazon_monitor.enrichment', operation: 'enrich_claim_orders', severity: 'warn', accountId: store.accountId, errorMessage: d.errorMessage, stack: d.stack, context: { findingId: row.id } });
	}
}

/** Account-level issues: how the account got here, from the reports and notifications already saved (no Amazon calls). */
async function enrichAccountHealth(
	ctx: JobContext, store: MonitoredStore, focusIds: ReadonlySet<string>,
	row: { id: string; evidence: { enrichment?: { dataHash?: string; forKey?: string; enrichedAt?: string } } }
): Promise<void> {
	try {
		const [snaps, notes] = await Promise.all([
			sql<{ data: PerformanceSnapshot; captured_at: Date }[]>`
				SELECT data, captured_at FROM spapi_snapshots
				WHERE store_id = ${store.id} AND kind = 'performance' AND captured_at > now() - interval '45 days'
				ORDER BY captured_at DESC LIMIT 60`,
			sql<{ payload: Record<string, unknown>; event_time: Date | null; received_at: Date }[]>`
				SELECT payload, event_time, received_at FROM spapi_notifications
				WHERE store_id = ${store.id} AND notification_type = 'ACCOUNT_STATUS_CHANGED' AND received_at > now() - interval '90 days'
				ORDER BY COALESCE(event_time, received_at) DESC LIMIT 20`
		]);
		const notifications: StatusChange[] = [];
		for (const n of notes) {
			const c = readAccountStatusChange(n.payload);
			if (c) notifications.push({ at: (n.event_time ?? n.received_at).toISOString(), previous: c.previous, current: c.current });
		}
		const snapshots = snaps.map((s) => ({
			capturedAt: s.captured_at.toISOString(),
			snapshot: { ...s.data, marketplaces: (s.data?.marketplaces ?? []).filter((m) => focusIds.has(m.marketplaceId)) } as PerformanceSnapshot
		}));
		const key = healthKey(snapshots[0]?.capturedAt ?? null, [...notifications].sort((a, b) => b.at.localeCompare(a.at))[0]?.at ?? null);
		const prev = row.evidence.enrichment;
		if (prev?.forKey === key && prev.enrichedAt && Date.now() - Date.parse(prev.enrichedAt) < ctx.cfg.enrichmentMaxAgeHours * 3_600_000) return;
		const enrichment = buildHealthEnrichment({ marketplaceCode: ctx.cfg.focusMarketplaces.join(','), snapshots, notifications, now: new Date() });
		await sql`UPDATE spapi_issue_findings SET evidence = jsonb_set(evidence, '{enrichment}', ${sql.json(enrichment as unknown as Parameters<typeof sql.json>[0])}) WHERE id = ${row.id}`;
		ctx.bump('enrichments_collected');
		if (enrichment.dataHash !== (prev?.dataHash ?? null)) {
			await recordIssueEvents([{
				findingId: row.id, storeId: store.id, type: 'enriched', actor: 'enrichment',
				after: { reports: enrichment.reportsUsed, statusChanges: enrichment.statusChanges.length, badMetrics: enrichment.badMetrics.length },
				reason: { rule: 'enrichment_account_health', detail: `Collected the status history, score trend and ${enrichment.badMetrics.length} metric(s) rated bad from ${enrichment.reportsUsed} saved report(s).` },
				sourceRef: { sources: ['REPORT_SELLER_PERFORMANCE', 'SPN_ACCOUNT_STATUS_CHANGED'], operations: [], jobRunId: ctx.runId ?? null }
			}]);
		}
	} catch (e) {
		const d = describeError(e);
		ctx.bump('enrichment_errors');
		await logError({ source: 'amazon_monitor.enrichment', operation: 'enrich_account_health', severity: 'warn', accountId: store.accountId, errorMessage: d.errorMessage, stack: d.stack, context: { findingId: row.id } });
	}
}
