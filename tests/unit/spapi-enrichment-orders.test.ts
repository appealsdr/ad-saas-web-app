import { describe, it, expect } from 'vitest';
import { buildOrderEnrichment, orderInFocus, parseOrder, parseOrderFinances, parseOrderItems, renderOrderLines, type EnrichedOrder } from '$lib/server/amazon_monitor/enrichment-orders';
import { needsEnrichment, ENRICHABLE_TYPES } from '$lib/server/amazon_monitor/enrichment';

const money = (CurrencyAmount: number, CurrencyCode = 'USD') => ({ CurrencyAmount, CurrencyCode });
const FINANCES = {
	payload: {
		FinancialEvents: {
			ShipmentEventList: [{ AmazonOrderId: '111-1', PostedDate: '2026-11-01T00:00:00Z', ShipmentItemList: [{ ItemChargeList: [{ ChargeType: 'Principal', ChargeAmount: money(30) }], ItemFeeList: [{ FeeType: 'Commission', FeeAmount: money(-4.5) }] }] }],
			RefundEventList: [{ AmazonOrderId: '111-1', PostedDate: '2026-11-10T00:00:00Z', ShipmentItemAdjustmentList: [{ ItemChargeAdjustmentList: [{ ChargeAmount: money(-30) }], ItemFeeAdjustmentList: [{ FeeAmount: money(3) }] }] }],
			GuaranteeClaimEventList: [{ AmazonOrderId: '111-1', PostedDate: '2026-11-15T00:00:00Z', ShipmentItemAdjustmentList: [{ ItemChargeAdjustmentList: [{ ChargeAmount: money(-25) }] }] }],
			ChargebackEventList: [{ AmazonOrderId: '999-9', PostedDate: '2026-11-16T00:00:00Z', ShipmentItemAdjustmentList: [{ ItemChargeAdjustmentList: [{ ChargeAmount: money(-5) }] }] }]
		}
	}
};
const ORDER = {
	payload: {
		AmazonOrderId: '111-1', OrderStatus: 'Shipped', PurchaseDate: '2026-11-01T08:00:00Z', LatestShipDate: '2026-11-03T08:00:00Z', FulfillmentChannel: 'MFN', ShipmentServiceLevelCategory: 'Standard',
		NumberOfItemsShipped: 1, NumberOfItemsUnshipped: 0, IsReplacementOrder: false, OrderTotal: { CurrencyCode: 'USD', Amount: '30.00' },
		BuyerInfo: { BuyerEmail: 'buyer@marketplace.amazon.com', BuyerName: 'Jane Buyer' }, ShippingAddress: { Name: 'Jane Buyer', AddressLine1: '1 Main St' }
	}
};
const ITEMS = { payload: { OrderItems: [{ ASIN: 'B0ABCDEFGH', SellerSKU: 'SKU-1', Title: 'Desk lamp', QuantityOrdered: 1, ItemPrice: { CurrencyCode: 'USD', Amount: '30.00' }, GiftMessageText: 'private' }] } };

describe('order enrichment parsing', () => {
	it('builds the money trail for this order only, in date order, with a net', () => {
		const m = parseOrderFinances(FINANCES, '111-1');
		expect(m.events.map((e) => [e.type, e.amount])).toEqual([['Sale', 25.5], ['Refund', -27], ['A-to-z claim', -25]]);
		expect(m.net).toBe(-26.5);
		expect(m.currency).toBe('USD');
	});
	it('reads order facts and products and never keeps buyer or address data', () => {
		const o = parseOrder(ORDER);
		expect(o).toMatchObject({ status: 'Shipped', channel: 'MFN', shipService: 'Standard', itemsShipped: 1, isReplacement: false, total: { amount: 30, currency: 'USD' } });
		const products = parseOrderItems(ITEMS);
		expect(products).toEqual([{ sku: 'SKU-1', asin: 'B0ABCDEFGH', title: 'Desk lamp', quantity: 1, price: 30, currency: 'USD' }]);
		const stored = JSON.stringify([o, products]);
		for (const secret of ['buyer@marketplace', 'Jane', '1 Main St', 'private']) expect(stored).not.toContain(secret);
	});
	it('copes with empty or odd answers', () => {
		for (const bad of [null, undefined, 'x', 7, [], {}, { payload: { FinancialEvents: { RefundEventList: [null, 3, {}] } } }]) {
			expect(() => parseOrderFinances(bad, 'x')).not.toThrow();
			expect(() => parseOrder(bad)).not.toThrow();
			expect(() => parseOrderItems(bad)).not.toThrow();
		}
		expect(parseOrder({})).toBeNull();
		expect(parseOrderFinances({}, 'x')).toEqual({ events: [], net: null, currency: null });
	});
	it('only orders on the focus marketplace are looked up', () => {
		expect(orderInFocus('Amazon.com', ['US'])).toBe(true);
		expect(orderInFocus('Amazon.ca', ['US'])).toBe(false);
		expect(orderInFocus('Amazon.ca', ['US', 'CA'])).toBe(true);
		expect(orderInFocus(null, ['US'])).toBe(true);
		expect(orderInFocus('Amazon.de', ['DE'])).toBe(true); // unknown name for the code: do not skip
	});
});

describe('order enrichment rendering and bookkeeping', () => {
	const NOW = new Date('2026-12-01T00:00:00Z');
	const order = (): EnrichedOrder => ({ orderId: '111-1', money: parseOrderFinances(FINANCES, '111-1'), order: parseOrder(ORDER), products: parseOrderItems(ITEMS) });
	it('renders the order, products, each money event and the net', () => {
		const text = renderOrderLines([order()], [{ section: 'order', status: 403, message: 'x', subject: '222-2' }], 3).join('\n');
		for (const part of ['Order 111-1 · Shipped · MFN', 'Ship by 2026-11-03', 'Product: Desk lamp · SKU SKU-1', 'A-to-z claim: -25.00 USD', 'Net for this order: -26.50 USD', '2 more order(s) not looked up', 'Amazon denied access']) expect(text).toContain(part);
	});
	it('says so when the money trail is missing', () => {
		expect(renderOrderLines([{ orderId: '1', money: null, order: null, products: null }], [], 1).join('\n')).toContain('Money trail: not available');
	});
	it('re-collects when a new order appears, not for the same orders', () => {
		const e = buildOrderEnrichment({ marketplaceCode: 'US', orderIds: ['111-1'], items: [order()], unavailable: [], now: NOW });
		expect(needsEnrichment(e, ['111-1'], new Date(NOW.getTime() + 3_600_000), 24)).toBe(false);
		expect(needsEnrichment(e, ['111-1', '222-2'], NOW, 24)).toBe(true);
		expect(e.dataHash).toBe(buildOrderEnrichment({ marketplaceCode: 'US', orderIds: ['111-1'], items: [order()], unavailable: [], now: new Date('2026-12-05T00:00:00Z') }).dataHash);
	});
	it('claims and chargebacks are enrichable', () => {
		for (const t of ['BLOCKED_LISTING', 'AZ_CLAIMS', 'CHARGEBACK']) expect(ENRICHABLE_TYPES.has(t)).toBe(true);
		expect(ENRICHABLE_TYPES.has('ODR')).toBe(false);
	});
});
