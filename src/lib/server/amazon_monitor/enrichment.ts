/**
 * Extra detail collected from Amazon for an issue the scan already found, so a
 * technician does not have to look it up first. Pure parsing and rendering:
 * the calls themselves are in enrich-run.ts. Everything tolerates missing
 * fields, because Amazon omits what it does not know.
 *
 * Blocked listings: per SKU, the listing itself (status, price, stock), its
 * catalog page (brand, title, sales rank) and whether the seller is restricted
 * from selling it (approval needed).
 */
import { createHash } from 'node:crypto';

export interface EnrichedListing {
	sku: string;
	asin: string | null;
	title: string | null;
	brand: string | null;
	productType: string | null;
	/** BUYABLE / DISCOVERABLE from Amazon; empty = neither. */
	status: string[];
	price: { amount: number; currency: string | null } | null;
	fulfillment: { channel: string; quantity: number | null }[];
	issues: { code: string; message: string; severity: string; categories: string[]; actions: string[] }[];
	imageUrl: string | null;
	salesRank: { title: string; rank: number } | null;
	restrictions: { reasonCode: string; message: string; approvalLinks: string[] }[] | null;
}

export interface Unavailable {
	section: 'listing' | 'catalog' | 'restrictions' | 'money' | 'order' | 'products';
	/** HTTP status Amazon answered with, or null for a network problem. */
	status: number | null;
	message: string;
	/** What it affects, e.g. the SKU or ASIN. */
	subject: string;
}

export interface Enrichment {
	kind: 'blocked_listing';
	/** Which items this was collected for: changes when the SKU list changes. */
	forKey: string;
	enrichedAt: string;
	/** Fingerprint of the collected data (not the time), to tell a real change from a refresh. */
	dataHash: string;
	marketplace: string;
	items: EnrichedListing[];
	itemsTotal: number;
	unavailable: Unavailable[];
	/** Rendered text for the Case description and the admin page. */
	lines: string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const numOf = (v: unknown): number | null => {
	const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
	return Number.isFinite(n) ? n : null;
};
const forMarketplace = (list: unknown, marketplaceId: string): Obj => {
	const rows = arr(list).map(obj);
	return rows.find((r) => r.marketplaceId === marketplaceId) ?? rows[0] ?? {};
};

/** Stable key for a set of SKUs (order does not matter). */
export function enrichmentKey(skus: string[]): string {
	return createHash('sha1').update([...new Set(skus)].sort().join('\n')).digest('hex').slice(0, 16);
}

/** Response of getListingsItem. */
export function parseListing(raw: unknown, marketplaceId: string): Pick<EnrichedListing, 'asin' | 'title' | 'productType' | 'status' | 'price' | 'fulfillment' | 'issues' | 'imageUrl'> {
	const r = obj(raw);
	const summary = forMarketplace(r.summaries, marketplaceId);
	const offer = arr(r.offers).map(obj).find((o) => !o.marketplaceId || o.marketplaceId === marketplaceId);
	const price = obj(offer?.price);
	const amount = numOf(price.amount ?? price.listingPrice);
	return {
		asin: str(summary.asin),
		title: str(summary.itemName),
		productType: str(summary.productType),
		status: arr(summary.status).map(str).filter((s): s is string => !!s),
		price: amount === null ? null : { amount, currency: str(price.currencyCode ?? price.currency) },
		fulfillment: arr(r.fulfillmentAvailability).map(obj).map((f) => ({ channel: str(f.fulfillmentChannelCode) ?? 'unknown', quantity: numOf(f.quantity) })),
		issues: arr(r.issues).map(obj)
			.filter((i) => !Array.isArray(i.marketplaceIds) || (i.marketplaceIds as unknown[]).includes(marketplaceId))
			.map((i) => ({
				code: str(i.code) ?? '?', message: (str(i.message) ?? '').slice(0, 300), severity: str(i.severity) ?? 'UNKNOWN',
				categories: arr(i.categories).map(str).filter((c): c is string => !!c),
				actions: arr(obj(i.enforcements).actions).map((a) => str(obj(a).action)).filter((a): a is string => !!a)
			}))
			.slice(0, 10),
		imageUrl: str(obj(summary.mainImage).link)
	};
}

/** Response of getCatalogItem (summaries, images, salesRanks). */
export function parseCatalog(raw: unknown, marketplaceId: string): Pick<EnrichedListing, 'brand' | 'title' | 'imageUrl' | 'salesRank'> {
	const r = obj(raw);
	const summary = forMarketplace(r.summaries, marketplaceId);
	const images = arr(forMarketplace(r.images, marketplaceId).images).map(obj);
	const main = images.find((i) => i.variant === 'MAIN') ?? images[0];
	const ranks = forMarketplace(r.salesRanks, marketplaceId);
	const rank = [...arr(ranks.displayGroupRanks), ...arr(ranks.classificationRanks)].map(obj).find((x) => numOf(x.rank) !== null);
	return {
		brand: str(summary.brand) ?? str(summary.manufacturer),
		title: str(summary.itemName),
		imageUrl: str(main?.link),
		salesRank: rank ? { title: str(rank.title) ?? 'Category', rank: numOf(rank.rank) as number } : null
	};
}

/** Response of getListingsRestrictions. Empty list = the seller may list it. */
export function parseRestrictions(raw: unknown): NonNullable<EnrichedListing['restrictions']> {
	const out: NonNullable<EnrichedListing['restrictions']> = [];
	for (const restriction of arr(obj(raw).restrictions).map(obj)) {
		for (const reason of arr(restriction.reasons).map(obj)) {
			out.push({
				reasonCode: str(reason.reasonCode) ?? 'UNKNOWN',
				message: (str(reason.message) ?? '').slice(0, 300),
				approvalLinks: arr(reason.links).map(obj).map((l) => str(l.resource)).filter((l): l is string => !!l).slice(0, 3)
			});
		}
	}
	return out.slice(0, 5);
}

const money = (p: EnrichedListing['price']) => (p ? `${p.amount.toFixed(2)}${p.currency ? ` ${p.currency}` : ''}` : 'n/a');

export function renderListingLines(items: EnrichedListing[], unavailable: Unavailable[], itemsTotal: number): string[] {
	const lines: string[] = [];
	for (const i of items) {
		const stock = i.fulfillment.length ? i.fulfillment.map((f) => `${f.channel}${f.quantity !== null ? ` ${f.quantity}` : ''}`).join(', ') : 'n/a';
		lines.push(`• SKU ${i.sku}${i.asin ? ` · ASIN ${i.asin}` : ''}${i.title ? ` · ${i.title.slice(0, 100)}` : ''}`);
		lines.push(`    ${i.brand ? `Brand ${i.brand} · ` : ''}Status ${i.status.length ? i.status.join('/') : 'not buyable or discoverable'} · Price ${money(i.price)} · Stock ${stock}${i.salesRank ? ` · Rank #${i.salesRank.rank} in ${i.salesRank.title}` : ''}`);
		for (const x of i.issues.slice(0, 3)) lines.push(`    Issue ${x.code} [${x.severity}]${x.actions.length ? ` ${x.actions.join(', ')}` : ''}: ${x.message.slice(0, 160)}`);
		if (i.restrictions === null) lines.push('    Restrictions: not checked');
		else if (i.restrictions.length === 0) lines.push('    Restrictions: none; the seller may list this product');
		else for (const r of i.restrictions) lines.push(`    Restriction ${r.reasonCode}: ${r.message.slice(0, 160)}${r.approvalLinks.length ? ` (apply: ${r.approvalLinks[0]})` : ''}`);
	}
	if (itemsTotal > items.length) lines.push(`• … ${itemsTotal - items.length} more SKU(s) not looked up`);
	for (const u of unavailable.slice(0, 6)) lines.push(`Not available (${u.section}, ${u.subject}): ${u.status === 403 ? 'Amazon denied access; the app role is probably missing' : u.status === 404 ? 'not found' : u.message.slice(0, 120)}${u.status ? ` [HTTP ${u.status}]` : ''}`);
	return lines;
}

export function buildBlockedListingEnrichment(args: {
	marketplaceId: string; marketplaceCode: string; itemsTotal: number; skus: string[];
	items: EnrichedListing[]; unavailable: Unavailable[]; now: Date;
}): Enrichment {
	const dataHash = createHash('sha1').update(JSON.stringify([args.items, args.unavailable.map((u) => [u.section, u.status, u.subject])])).digest('hex').slice(0, 16);
	return {
		kind: 'blocked_listing', forKey: enrichmentKey(args.skus), enrichedAt: args.now.toISOString(), dataHash, marketplace: args.marketplaceCode,
		items: args.items, itemsTotal: args.itemsTotal, unavailable: args.unavailable.slice(0, 20), lines: renderListingLines(args.items, args.unavailable, args.itemsTotal)
	};
}

/** Issue types that get extra lookups (the admin page says so for the others). */
export const ENRICHABLE_TYPES: ReadonlySet<string> = new Set(['BLOCKED_LISTING', 'AZ_CLAIMS', 'CHARGEBACK', 'ACCOUNT_AT_RISK', 'SUSPENDED_ACCOUNT', 'FBA_ACCOUNT_SUSPENSION', 'FBM_ACCOUNT_SUSPENSION']);

/** True when the issue needs (re)collecting: nothing yet, a different SKU list, or older than the limit. */
export function needsEnrichment(existing: unknown, skus: string[], now: Date, maxAgeHours: number): boolean {
	const e = obj(existing);
	if (!e.forKey || !e.enrichedAt) return true;
	if (e.forKey !== enrichmentKey(skus)) return true;
	const at = Date.parse(String(e.enrichedAt));
	return !Number.isFinite(at) || now.getTime() - at > maxAgeHours * 3_600_000;
}
