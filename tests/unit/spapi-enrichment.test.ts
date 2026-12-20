import { describe, it, expect } from 'vitest';
import { buildBlockedListingEnrichment, enrichmentKey, needsEnrichment, parseCatalog, parseListing, parseRestrictions, renderListingLines, type EnrichedListing } from '$lib/server/amazon_monitor/enrichment';
import { mergeFinding } from '$lib/server/amazon_monitor/findings';
import { detectFindings } from '$lib/server/amazon_monitor/detectors';
import { buildMonitorBlock, type CaseContext } from '$lib/server/amazon_monitor/case-builder';
import { parseMonitorConfig } from '$lib/server/amazon_monitor/config';

const US = 'ATVPDKIKX0DER';

const LISTING = {
	sku: 'SKU-1',
	summaries: [{ marketplaceId: US, asin: 'B0ABCDEFGH', itemName: 'Desk lamp', productType: 'LAMP', status: ['DISCOVERABLE'], mainImage: { link: 'https://img/1.jpg' } }],
	issues: [
		{ code: '18027', message: 'Suppressed', severity: 'ERROR', categories: ['INVALID_ATTRIBUTE'], enforcements: { actions: [{ action: 'LISTING_SUPPRESSED' }] } },
		{ code: 'OTHER_MKT', message: 'Not us', severity: 'ERROR', marketplaceIds: ['A2EUQ1WTGCTBG2'] }
	],
	offers: [{ marketplaceId: US, offerType: 'B2C', price: { currencyCode: 'USD', amount: '19.99' } }],
	fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: 12 }]
};
const CATALOG = {
	asin: 'B0ABCDEFGH',
	summaries: [{ marketplaceId: US, brand: 'Acme', itemName: 'Desk lamp LED' }],
	images: [{ marketplaceId: US, images: [{ variant: 'PT01', link: 'https://img/pt.jpg' }, { variant: 'MAIN', link: 'https://img/main.jpg' }] }],
	salesRanks: [{ marketplaceId: US, displayGroupRanks: [{ title: 'Home & Kitchen', rank: 1234 }] }]
};
const RESTRICTIONS = { restrictions: [{ marketplaceId: US, reasons: [{ reasonCode: 'APPROVAL_REQUIRED', message: 'Approval required.', links: [{ resource: 'https://sellercentral.amazon.com/approve', verb: 'GET' }] }] }] };

describe('enrichment parsing', () => {
	it('reads a listing: status, price, stock, issues for this marketplace only', () => {
		const l = parseListing(LISTING, US);
		expect(l).toMatchObject({ asin: 'B0ABCDEFGH', title: 'Desk lamp', status: ['DISCOVERABLE'], price: { amount: 19.99, currency: 'USD' }, fulfillment: [{ channel: 'DEFAULT', quantity: 12 }], imageUrl: 'https://img/1.jpg' });
		expect(l.issues.map((i) => i.code)).toEqual(['18027']);
		expect(l.issues[0].actions).toEqual(['LISTING_SUPPRESSED']);
	});
	it('reads the catalog page: brand, main image, sales rank', () => {
		expect(parseCatalog(CATALOG, US)).toEqual({ brand: 'Acme', title: 'Desk lamp LED', imageUrl: 'https://img/main.jpg', salesRank: { title: 'Home & Kitchen', rank: 1234 } });
	});
	it('reads restrictions, and an empty answer means none', () => {
		expect(parseRestrictions(RESTRICTIONS)).toEqual([{ reasonCode: 'APPROVAL_REQUIRED', message: 'Approval required.', approvalLinks: ['https://sellercentral.amazon.com/approve'] }]);
		expect(parseRestrictions({ restrictions: [] })).toEqual([]);
	});
	it('copes with empty or wrong-shaped answers', () => {
		for (const bad of [null, undefined, 'x', 3, [], {}, { summaries: 'no', issues: [null, 4], offers: [1] }]) {
			expect(() => parseListing(bad, US)).not.toThrow();
			expect(() => parseCatalog(bad, US)).not.toThrow();
			expect(() => parseRestrictions(bad)).not.toThrow();
		}
		expect(parseListing({}, US)).toMatchObject({ asin: null, price: null, status: [], fulfillment: [], issues: [] });
	});
});

describe('enrichment bookkeeping', () => {
	const item = (over: Partial<EnrichedListing> = {}): EnrichedListing => ({
		sku: 'SKU-1', asin: 'B0ABCDEFGH', title: 'Desk lamp', brand: 'Acme', productType: null, status: [], price: { amount: 19.99, currency: 'USD' },
		fulfillment: [{ channel: 'DEFAULT', quantity: 0 }], issues: [], imageUrl: null, salesRank: null, restrictions: [{ reasonCode: 'APPROVAL_REQUIRED', message: 'Approval required.', approvalLinks: ['https://x/y'] }], ...over
	});
	const NOW = new Date('2026-12-01T10:00:00Z');
	const build = (items: EnrichedListing[], un: { section: 'listing' | 'catalog' | 'restrictions'; status: number | null; message: string; subject: string }[] = [], skus = ['SKU-1']) =>
		buildBlockedListingEnrichment({ marketplaceId: US, marketplaceCode: 'US', itemsTotal: skus.length, skus, items, unavailable: un, now: NOW });

	it('the key ignores SKU order, and changes when the SKU list changes', () => {
		expect(enrichmentKey(['b', 'a'])).toBe(enrichmentKey(['a', 'b', 'a']));
		expect(enrichmentKey(['a'])).not.toBe(enrichmentKey(['a', 'b']));
	});
	it('decides when to look again: first time, a new SKU, or too old', () => {
		const e = build([item()]);
		expect(needsEnrichment(undefined, ['SKU-1'], NOW, 24)).toBe(true);
		expect(needsEnrichment(e, ['SKU-1'], new Date(NOW.getTime() + 3_600_000), 24)).toBe(false);
		expect(needsEnrichment(e, ['SKU-1', 'SKU-2'], NOW, 24)).toBe(true);
		expect(needsEnrichment(e, ['SKU-1'], new Date(NOW.getTime() + 25 * 3_600_000), 24)).toBe(true);
	});
	it('the data fingerprint ignores the time but sees a real change', () => {
		const a = build([item()]);
		const later = buildBlockedListingEnrichment({ marketplaceId: US, marketplaceCode: 'US', itemsTotal: 1, skus: ['SKU-1'], items: [item()], unavailable: [], now: new Date('2026-12-02T00:00:00Z') });
		expect(later.dataHash).toBe(a.dataHash);
		expect(build([item({ price: { amount: 24, currency: 'USD' } })]).dataHash).not.toBe(a.dataHash);
	});
	it('renders readable lines, including restrictions and what was not available', () => {
		const text = renderListingLines([item(), item({ sku: 'SKU-2', restrictions: [], status: ['BUYABLE'] }), item({ sku: 'SKU-3', restrictions: null })], [{ section: 'listing', status: 403, message: 'denied', subject: 'SKU-9' }], 5).join('\n');
		expect(text).toContain('Restriction APPROVAL_REQUIRED');
		expect(text).toContain('none; the seller may list this product');
		expect(text).toContain('Restrictions: not checked');
		expect(text).toContain('Amazon denied access; the app role is probably missing');
		expect(text).toContain('2 more SKU(s) not looked up');
	});
});

describe('enrichment survives a re-detection and reaches the Case', () => {
	const issue = { code: '18027', message: 'Suppressed', severity: 'ERROR' as const, categories: [], enforcementActions: ['LISTING_SUPPRESSED'], exemption: null };
	const found = () => detectFindings({ now: new Date('2026-12-01T00:00:00Z'), repeatWindowDays: 180, listingIssues: [{ marketplaceId: US, sku: 'SKU-1', asin: 'B0ABCDEFGH', productName: 'Desk lamp', issues: [issue] }] }).findings[0];

	it('mergeFinding keeps the enrichment stored on the issue', () => {
		const f = found();
		const enrichment = { forKey: 'k', lines: ['• SKU SKU-1'] };
		const merged = mergeFinding({ id: '1', status: 'review', severity: 'high', confidence: 'high', evidence: { items: f.items, enrichment }, sfdcCaseId: null }, f, new Set());
		expect(merged.evidence.enrichment).toEqual(enrichment);
		expect(merged.evidence.reason).toEqual(f.reason);
	});
	it('the Case block shows the collected lines', () => {
		const f = found();
		const ctx: CaseContext = {
			finding: { id: 'f', issueType: 'BLOCKED_LISTING', severity: 'high', confidence: 'high', title: f.title, firstSeenAt: 'a', lastSeenAt: 'b', evidence: { summary: f.summary, items: f.items, enrichment: { lines: ['• SKU SKU-1 · ASIN B0ABCDEFGH', '    Restriction APPROVAL_REQUIRED: Approval required.'] } }, sources: ['LISTINGS_ITEMS'] },
			store: { id: 's', name: 'S', sellerId: 'A1', marketplaces: 'US', sfdcStoreId: 'a0X', sfdcAccountId: '001', sfdcContactId: null },
			health: null, performance: null, otherFindings: [], recordTypeId: null, caseOrigin: null
		};
		expect(buildMonitorBlock(ctx)).toContain('Details collected from Amazon:');
		expect(buildMonitorBlock(ctx)).toContain('Restriction APPROVAL_REQUIRED');
	});
	it('can be switched off or limited from the environment', () => {
		expect(parseMonitorConfig({}).enrichIssues).toBe(true);
		expect(parseMonitorConfig({ SPAPI_MONITOR_ENRICH: 'false' }).enrichIssues).toBe(false);
		expect(parseMonitorConfig({ SPAPI_MONITOR_ENRICH_MAX_SKUS: '9999' }).enrichmentMaxSkus).toBe(50);
	});
});
