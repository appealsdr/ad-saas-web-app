/**
 * Detail for A-to-z claims and chargebacks: for each affected order, the money
 * trail (sale, refund, claim, chargeback, fees) from Finances, the order's own
 * facts (status, dates, fulfilment) and the products on it.
 *
 * Pure parsing and rendering; the calls are in enrich-run.ts. No buyer data is
 * read or kept: no name, address, email or phone, even though the Orders API
 * can return some of it. Everything tolerates missing fields.
 */
import { createHash } from 'node:crypto';
import type { Unavailable } from './enrichment';

export interface OrderMoneyEvent {
	/** Sale, Refund, A-to-z claim, Chargeback, Adjustment. */
	type: string;
	postedDate: string | null;
	amount: number;
	currency: string | null;
}

export interface EnrichedOrder {
	orderId: string;
	money: { events: OrderMoneyEvent[]; net: number | null; currency: string | null } | null;
	order: {
		status: string | null; purchaseDate: string | null; latestShipDate: string | null; latestDeliveryDate: string | null; lastUpdateDate: string | null;
		channel: string | null; shipService: string | null; itemsShipped: number | null; itemsUnshipped: number | null; isReplacement: boolean | null;
		total: { amount: number; currency: string | null } | null;
	} | null;
	products: { sku: string | null; asin: string | null; title: string | null; quantity: number | null; price: number | null; currency: string | null }[] | null;
}

export interface OrderEnrichment {
	kind: 'claim_orders';
	forKey: string;
	enrichedAt: string;
	dataHash: string;
	marketplace: string;
	items: EnrichedOrder[];
	itemsTotal: number;
	unavailable: Unavailable[];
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
const round2 = (n: number) => Math.round(n * 100) / 100;
/** SP-API wraps most answers in { payload }. */
const unwrap = (raw: unknown): Obj => {
	const r = obj(raw);
	return r.payload && typeof r.payload === 'object' ? obj(r.payload) : r;
};

const EVENT_LISTS: [string, string][] = [
	['ShipmentEventList', 'Sale'], ['RefundEventList', 'Refund'], ['GuaranteeClaimEventList', 'A-to-z claim'],
	['ChargebackEventList', 'Chargeback'], ['AdjustmentEventList', 'Adjustment']
];
const ITEM_LISTS = ['ShipmentItemList', 'ShipmentItemAdjustmentList'];
const AMOUNT_LISTS = ['ItemChargeList', 'ItemChargeAdjustmentList', 'ItemFeeList', 'ItemFeeAdjustmentList'];

function eventTotal(ev: Obj): { amount: number; currency: string | null } | null {
	let total = 0;
	let currency: string | null = null;
	let any = false;
	const add = (m: unknown) => {
		const o = obj(m);
		const n = numOf(o.CurrencyAmount);
		if (n !== null) {
			total += n;
			currency = str(o.CurrencyCode) ?? currency;
			any = true;
		}
	};
	for (const l of ITEM_LISTS) for (const item of arr(ev[l]).map(obj)) for (const a of AMOUNT_LISTS) for (const c of arr(item[a]).map(obj)) add(c.ChargeAmount ?? c.FeeAmount);
	if (!any && ev.AdjustmentAmount) add(ev.AdjustmentAmount);
	return any ? { amount: round2(total), currency } : null;
}

/** Response of listFinancialEventsByOrderId. */
export function parseOrderFinances(raw: unknown, orderId: string): NonNullable<EnrichedOrder['money']> {
	const fe = obj(unwrap(raw).FinancialEvents);
	const events: OrderMoneyEvent[] = [];
	for (const [list, type] of EVENT_LISTS) {
		for (const ev of arr(fe[list]).map(obj)) {
			if (ev.AmazonOrderId && ev.AmazonOrderId !== orderId) continue;
			const t = eventTotal(ev);
			if (t) events.push({ type, postedDate: str(ev.PostedDate), amount: t.amount, currency: t.currency });
		}
	}
	events.sort((a, b) => (a.postedDate ?? '').localeCompare(b.postedDate ?? ''));
	const net = events.length ? round2(events.reduce((s, e) => s + e.amount, 0)) : null;
	return { events: events.slice(0, 20), net, currency: events.find((e) => e.currency)?.currency ?? null };
}

/** Response of getOrder. Reads only the order's facts, never buyer or address fields. */
export function parseOrder(raw: unknown): NonNullable<EnrichedOrder['order']> | null {
	const o = unwrap(raw);
	if (!o.AmazonOrderId && !o.OrderStatus) return null;
	const total = obj(o.OrderTotal);
	const amount = numOf(total.Amount);
	return {
		status: str(o.OrderStatus), purchaseDate: str(o.PurchaseDate), latestShipDate: str(o.LatestShipDate), latestDeliveryDate: str(o.LatestDeliveryDate),
		lastUpdateDate: str(o.LastUpdateDate), channel: str(o.FulfillmentChannel), shipService: str(o.ShipmentServiceLevelCategory) ?? str(o.ShipServiceLevel),
		itemsShipped: numOf(o.NumberOfItemsShipped), itemsUnshipped: numOf(o.NumberOfItemsUnshipped),
		isReplacement: typeof o.IsReplacementOrder === 'boolean' ? o.IsReplacementOrder : o.IsReplacementOrder === 'true' ? true : o.IsReplacementOrder === 'false' ? false : null,
		total: amount === null ? null : { amount, currency: str(total.CurrencyCode) }
	};
}

/** Response of getOrderItems. */
export function parseOrderItems(raw: unknown): NonNullable<EnrichedOrder['products']> {
	return arr(unwrap(raw).OrderItems).map(obj).map((i) => {
		const price = obj(i.ItemPrice);
		return {
			sku: str(i.SellerSKU), asin: str(i.ASIN), title: str(i.Title)?.slice(0, 120) ?? null, quantity: numOf(i.QuantityOrdered),
			price: numOf(price.Amount), currency: str(price.CurrencyCode)
		};
	}).slice(0, 10);
}

const m = (n: number | null | undefined, c: string | null | undefined) => (n === null || n === undefined ? 'n/a' : `${n.toFixed(2)}${c ? ` ${c}` : ''}`);
const day = (v: string | null) => (v ? v.slice(0, 10) : 'n/a');

export function renderOrderLines(items: EnrichedOrder[], unavailable: Unavailable[], itemsTotal: number): string[] {
	const lines: string[] = [];
	for (const o of items) {
		lines.push(`• Order ${o.orderId}${o.order?.status ? ` · ${o.order.status}` : ''}${o.order?.channel ? ` · ${o.order.channel}` : ''}`);
		if (o.order) {
			lines.push(`    Purchased ${day(o.order.purchaseDate)} · Ship by ${day(o.order.latestShipDate)} · Deliver by ${day(o.order.latestDeliveryDate)} · Items shipped ${o.order.itemsShipped ?? 'n/a'}, not shipped ${o.order.itemsUnshipped ?? 'n/a'}${o.order.isReplacement ? ' · replacement order' : ''}`);
		}
		for (const p of o.products ?? []) lines.push(`    Product: ${p.title ?? 'untitled'}${p.sku ? ` · SKU ${p.sku}` : ''}${p.asin ? ` · ASIN ${p.asin}` : ''} · qty ${p.quantity ?? 'n/a'} · ${m(p.price, p.currency)}`);
		if (o.money) {
			for (const e of o.money.events) lines.push(`    ${day(e.postedDate)} ${e.type}: ${m(e.amount, e.currency)}`);
			lines.push(`    Net for this order: ${m(o.money.net, o.money.currency)}`);
		} else lines.push('    Money trail: not available');
	}
	if (itemsTotal > items.length) lines.push(`• … ${itemsTotal - items.length} more order(s) not looked up`);
	for (const u of unavailable.slice(0, 6)) {
		const why = u.status === 403 ? 'Amazon denied access; the app role is probably missing' : u.status === 404 ? 'not found' : u.message.slice(0, 120);
		lines.push(`Not available (${u.section}, ${u.subject}): ${why}${u.status ? ` [HTTP ${u.status}]` : ''}`);
	}
	return lines;
}

export function buildOrderEnrichment(args: { marketplaceCode: string; orderIds: string[]; items: EnrichedOrder[]; unavailable: Unavailable[]; now: Date }): OrderEnrichment {
	const dataHash = createHash('sha1').update(JSON.stringify([args.items, args.unavailable.map((u) => [u.section, u.status, u.subject])])).digest('hex').slice(0, 16);
	return {
		kind: 'claim_orders', forKey: createHash('sha1').update([...new Set(args.orderIds)].sort().join('\n')).digest('hex').slice(0, 16),
		enrichedAt: args.now.toISOString(), dataHash, marketplace: args.marketplaceCode, items: args.items, itemsTotal: new Set(args.orderIds).size,
		unavailable: args.unavailable.slice(0, 20), lines: renderOrderLines(args.items, args.unavailable, new Set(args.orderIds).size)
	};
}

const MARKETPLACE_NAME: Record<string, string> = { US: 'Amazon.com', CA: 'Amazon.ca', MX: 'Amazon.com.mx', BR: 'Amazon.com.br' };

/** Finances names the marketplace ("Amazon.com"). Orders outside the monitor's focus are not looked up. */
export function orderInFocus(marketplaceName: string | null | undefined, focusCodes: readonly string[]): boolean {
	const names = focusCodes.map((c) => MARKETPLACE_NAME[c]).filter((n): n is string => !!n);
	if (!marketplaceName || names.length === 0) return true; // unknown: look it up rather than miss it
	return names.some((n) => n.toLowerCase() === marketplaceName.toLowerCase());
}
