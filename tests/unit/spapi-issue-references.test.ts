import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ISSUE_TYPES } from '$lib/server/amazon_monitor/catalog';
import { contextFromEvidence, referenceFor, typesWithoutReference } from '$lib/server/amazon_monitor/references';
import { parseIssueFilters } from '$lib/server/amazon_monitor/issue-admin';

describe('Amazon references', () => {
	it('every catalog issue type has a main link, steps and notes', () => {
		expect(typesWithoutReference()).toEqual([]);
		expect(ISSUE_TYPES.length).toBeGreaterThan(30);
	});
	it('only links to Seller Central\'s top level and public product pages (deep Seller Central links go stale)', () => {
		for (const t of ISSUE_TYPES) {
			const r = referenceFor(t.key, { items: [{ asin: 'B0ABCDEFGH' }] });
			expect(r.mainLink.url).toBe('https://sellercentral.amazon.com/');
			for (const l of r.directLinks) expect(l.url).toMatch(/^https:\/\/www\.amazon\.com\/dp\/[A-Z0-9]{10}$/);
		}
	});
	it('steps use the issue\'s own SKU, ASIN or order id when the evidence has them', () => {
		const listing = referenceFor('BLOCKED_LISTING', { items: [{ sku: 'SKU-9', asin: 'B0ABCDEFGH' }] });
		expect(listing.steps.join(' ')).toContain('SKU SKU-9');
		expect(listing.directLinks[0].url).toBe('https://www.amazon.com/dp/B0ABCDEFGH');
		expect(referenceFor('AZ_CLAIMS', { items: [{ orderId: '111-222' }] }).steps.join(' ')).toContain('order 111-222');
		expect(referenceFor('VIOLATION_HIGH_IMPACT', { label: 'Product authenticity' }).steps.join(' ')).toContain('Product authenticity');
	});
	it('copes with missing or odd evidence and never invents a product link', () => {
		for (const ev of [null, undefined, 'x', 5, {}, { items: 'no' }, { items: [null, 3, { asin: 'bad' }] }]) {
			const r = referenceFor('BLOCKED_LISTING', ev);
			expect(r.directLinks).toEqual([]);
			expect(r.steps.length).toBeGreaterThan(0);
		}
		expect(contextFromEvidence({ items: [{ asin: 'B0ABCDEFGH' }, { asin: 'B0ABCDEFGH' }] }).asins).toEqual(['B0ABCDEFGH']);
	});
	it('names the metric for performance issues', () => {
		expect(referenceFor('LSR', {}).steps.join(' ')).toContain('LSR (Late Shipment Rate)');
	});
	it('drafts are marked unverified until someone confirms the menus', () => {
		expect(referenceFor('ODR', {}).verified).toBe(false);
	});
});

describe('issue list filters', () => {
	it('accepts only known values and a valid store id', () => {
		const f = parseIssueFilters(new URLSearchParams({ status: 'bogus', severity: 'high', type: 'ODR', store: 'nope', synced: 'maybe', page: '-3' }));
		expect(f).toEqual({ status: null, severity: 'high', type: 'ODR', storeId: null, synced: null, page: 1 });
	});
});

describe('the issues pages are admin-only', () => {
	const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
	it('every load calls requireStaff first', () => {
		for (const p of ['src/routes/admin/(console)/spapi-issues/+page.server.ts', 'src/routes/admin/(console)/spapi-issues/[issueId]/+page.server.ts']) {
			expect(read(p)).toMatch(/requireStaff\(event, 'accounts\.read'\)/);
		}
	});
	it('the pages live under the admin console and the read model never selects a token column', () => {
		const model = read('src/lib/server/amazon_monitor/issue-admin.ts');
		expect(model).not.toMatch(/refresh_token|access_token|client_secret/);
		expect(model).not.toMatch(/INSERT |UPDATE |DELETE /);
	});
});
