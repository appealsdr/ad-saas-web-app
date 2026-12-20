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
import { SpapiError, getCatalogItem, getListingsItem, getListingsRestrictions } from './spapi-client';
import { buildBlockedListingEnrichment, needsEnrichment, parseCatalog, parseListing, parseRestrictions, type EnrichedListing, type Unavailable } from './enrichment';
import { recordIssueEvents } from './issue-events';
import { traceStep } from './trace';

const SNAPSHOT_KIND = 'enrichment_listing';
const MAX_RAW_BYTES = 400_000;
const STOP_WHEN_MS_LEFT = 8_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Section = Unavailable['section'];

export async function enrichStoreIssues(ctx: JobContext, store: MonitoredStore, token: string, focusIds: ReadonlySet<string>): Promise<void> {
	if (!ctx.cfg.enrichIssues || !store.sellerId) return;
	const rows = await sql<{ id: string; subject_key: string; evidence: { items?: { key: string; sku?: string; asin?: string | null }[]; enrichment?: { dataHash?: string } } }[]>`
		SELECT id, subject_key, evidence FROM spapi_issue_findings
		WHERE store_id = ${store.id} AND issue_type = 'BLOCKED_LISTING' AND status NOT IN ('resolved', 'suppressed')
	`;
	for (const row of rows) {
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
