import { describe, it, expect } from 'vitest';
import { buildHealthEnrichment, badMetricsOf, healthKey, HEALTH_ISSUE_TYPES } from '$lib/server/amazon_monitor/enrichment-health';
import { ENRICHABLE_TYPES } from '$lib/server/amazon_monitor/enrichment';
import type { MarketplacePerformance, PerformanceSnapshot } from '$lib/server/amazon_monitor/performance';

const mp = (over: Partial<MarketplacePerformance> = {}): MarketplacePerformance => ({
	marketplaceId: 'ATVPDKIKX0DER', accountStatus: 'NORMAL', ahrScore: 700, ahrStatus: 'GOOD', odr: [], lsr: null, pfcr: null, vtr: null, otdr: null, policy: {}, ...over
});
const snap = (m: MarketplacePerformance): PerformanceSnapshot => ({ capturedAt: 'x', reportId: null, marketplaces: [m] });
const rate = (rate: number, status: 'GOOD' | 'BAD') => ({ rate, status, target: 0.01, targetCondition: 'LESS_THAN' as const, numerator: 3, denominator: 100 });
const NOW = new Date('2026-12-10T00:00:00Z');

describe('account health enrichment', () => {
	const snapshots = [
		{ capturedAt: '2026-12-09T06:00:00Z', snapshot: snap(mp({ accountStatus: 'AT_RISK', ahrScore: 150, ahrStatus: 'AT_RISK', odr: [{ ...rate(0.03, 'BAD'), channel: 'MFN', claims: 1, chargebacks: 0, negativeFeedback: 2 }], lsr: rate(0.02, 'BAD'), pfcr: rate(0.001, 'GOOD'), policy: { listingPolicyViolations: { count: 4, status: 'BAD' }, otherPolicyViolations: { count: 0, status: 'GOOD' } } })) },
		{ capturedAt: '2026-12-02T06:00:00Z', snapshot: snap(mp({ accountStatus: 'NORMAL', ahrScore: 640 })) }
	];
	const e = buildHealthEnrichment({ marketplaceCode: 'US', snapshots, notifications: [], now: NOW });

	it('lists only the metrics Amazon rates bad, with their counts and targets', () => {
		expect(e.badMetrics.map((b) => b.metric)).toEqual(['Order defect rate (MFN)', 'Late shipment rate', 'Listing policy violations']);
		const text = e.lines.join('\n');
		expect(text).toContain('Order defect rate (MFN): 3.00% (target below 1.00%), 3 of 100');
		expect(text).toContain('Listing policy violations: 4 defect(s)');
		expect(text).not.toContain('Pre-fulfillment');
	});
	it('shows the score movement and a status change seen between two reports', () => {
		expect(e.ahrChange).toEqual({ from: 640, to: 150, days: 7 });
		expect(e.statusChanges).toEqual([{ at: '2026-12-09T06:00:00Z', previous: 'NORMAL', current: 'AT_RISK' }]);
		expect(e.lines.join('\n')).toContain('NORMAL → AT_RISK');
	});
	it('does not repeat a change that a notification already reported', () => {
		const n = buildHealthEnrichment({ marketplaceCode: 'US', snapshots, notifications: [{ at: '2026-12-09T05:30:00Z', previous: 'NORMAL', current: 'AT_RISK' }], now: NOW });
		expect(n.statusChanges).toHaveLength(1);
		expect(n.statusChanges[0].at).toBe('2026-12-09T05:30:00Z');
	});
	it('copes with no saved report at all', () => {
		const none = buildHealthEnrichment({ marketplaceCode: 'US', snapshots: [], notifications: [], now: NOW });
		expect(none.lines.join('\n')).toContain('No Account Health report is saved');
		expect(none.ahrChange).toBeNull();
		expect(badMetricsOf([])).toEqual([]);
	});
	it('the key changes with a new report or a new status change, the fingerprint ignores the time', () => {
		expect(healthKey('a', null)).not.toBe(healthKey('b', null));
		expect(healthKey('a', null)).not.toBe(healthKey('a', 'c'));
		expect(buildHealthEnrichment({ marketplaceCode: 'US', snapshots, notifications: [], now: new Date('2026-12-20T00:00:00Z') }).dataHash).toBe(e.dataHash);
	});
	it('covers the four account-level issue types', () => {
		for (const t of ['ACCOUNT_AT_RISK', 'SUSPENDED_ACCOUNT', 'FBA_ACCOUNT_SUSPENSION', 'FBM_ACCOUNT_SUSPENSION']) {
			expect(HEALTH_ISSUE_TYPES.has(t)).toBe(true);
			expect(ENRICHABLE_TYPES.has(t)).toBe(true);
		}
	});
});
