/**
 * Normalizer for GET_V2_SELLER_PERFORMANCE_REPORT (the Seller Central
 * "Account Health" page as JSON). Pure — takes the parsed report document,
 * returns a compact snapshot the detectors and the case builder use.
 *
 * Shape verified against report-type-values-performance (developer-docs.amazon,
 * 2026-11-20):
 *   accountStatuses[]      { marketplaceId, status: NORMAL | AT_RISK | DEACTIVATED }
 *   performanceMetrics[]   per marketplace:
 *     accountHealthRating            { ahrStatus, ahrScore }   (score type/range undocumented)
 *     orderDefectRate.{afn,mfn}      { rate, status, targetValue, orderCount, orderWithDefects, claims, chargebacks, negativeFeedback }
 *     lateShipmentRate               { rate, status, targetValue, targetCondition, orderCount, lateShipmentCount }
 *     preFulfillmentCancellationRate { rate, …, orderCount, cancellationCount }
 *     validTrackingRate              { rate, …, shipmentCount, validTrackingCount }
 *     onTimeDeliveryRate             { rate, …, shipmentCountWithValidTracking, onTimeDeliveryCount }
 *     <policy category>              { status, targetValue, targetCondition, defectsCount }
 * Every metric's status is GOOD | BAD | NONE. The docs page and the GitHub
 * schema disagree in places (e.g. accountHealthRatingStatus vs ahrStatus), so
 * every read is tolerant and a missing value is null — never 0.
 */
import { normalizeAccountStatus, pick, type AccountStatus } from './spn-types';

export type MetricStatus = 'GOOD' | 'BAD' | 'NONE';

export interface RateMetric {
	rate: number | null;          // fraction 0..1
	status: MetricStatus | null;  // Amazon's own verdict
	target: number | null;        // fraction 0..1
	targetCondition: 'GREATER_THAN' | 'LESS_THAN' | 'EQUALS' | null;
	numerator: number | null;     // e.g. late shipments
	denominator: number | null;   // e.g. orders
}

export interface OdrChannel extends RateMetric {
	channel: 'AFN' | 'MFN';
	claims: number | null;
	chargebacks: number | null;
	negativeFeedback: number | null;
}

export interface PolicyMetric {
	count: number | null;
	status: MetricStatus | null;
}

export interface MarketplacePerformance {
	marketplaceId: string;
	accountStatus: AccountStatus | null;
	ahrScore: number | null;
	ahrStatus: string | null;
	odr: OdrChannel[];
	lsr: RateMetric | null;
	pfcr: RateMetric | null;
	vtr: RateMetric | null;
	otdr: RateMetric | null;
	policy: Record<string, PolicyMetric>;
}

export interface PerformanceSnapshot {
	capturedAt: string;
	reportId: string | null;
	marketplaces: MarketplacePerformance[];
}

/** Policy-violation categories documented for the V2 report. */
export const POLICY_CATEGORIES = [
	'listingPolicyViolations',
	'productAuthenticityCustomerComplaints',
	'productConditionCustomerComplaints',
	'productSafetyCustomerComplaints',
	'receivedIntellectualPropertyComplaints',
	'restrictedProductPolicyViolations',
	'suspectedIntellectualPropertyViolations',
	'foodAndProductSafetyIssues',
	'customerProductReviewsPolicyViolations', // docs page only, not in the GitHub schema
	'otherPolicyViolations',
	'documentRequests'
] as const;

export const POLICY_LABELS: Record<string, string> = {
	listingPolicyViolations: 'Listing policy violations',
	productAuthenticityCustomerComplaints: 'Product authenticity complaints',
	productConditionCustomerComplaints: 'Product condition complaints',
	productSafetyCustomerComplaints: 'Product safety complaints',
	receivedIntellectualPropertyComplaints: 'Received IP complaints',
	restrictedProductPolicyViolations: 'Restricted product policy violations',
	suspectedIntellectualPropertyViolations: 'Suspected IP violations',
	foodAndProductSafetyIssues: 'Food and product safety issues',
	customerProductReviewsPolicyViolations: 'Customer product reviews policy violations',
	otherPolicyViolations: 'Other policy violations',
	documentRequests: 'Document requests'
};

function num(v: unknown): number | null {
	if (typeof v === 'number' && Number.isFinite(v)) return v;
	if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
	return null;
}

/** Rates may come as a fraction (0.012) or a percentage (1.2); normalize to a fraction. */
function fraction(v: unknown): number | null {
	const n = num(v);
	if (n === null) return null;
	return n > 1 ? n / 100 : n;
}

function count(v: unknown): number | null {
	// Counts are either a bare number or { count, status }.
	const direct = num(v);
	if (direct !== null) return direct;
	return num(pick(v, 'count'));
}

function status(v: unknown): MetricStatus | null {
	const s = typeof v === 'string' ? v.trim().toUpperCase() : null;
	return s === 'GOOD' || s === 'BAD' || s === 'NONE' ? s : null;
}

function condition(v: unknown): RateMetric['targetCondition'] {
	const s = typeof v === 'string' ? v.trim().toUpperCase() : null;
	return s === 'GREATER_THAN' || s === 'LESS_THAN' || s === 'EQUALS' ? s : null;
}

function rateMetric(raw: unknown, numeratorKey: string, denominatorKey: string): RateMetric | null {
	if (raw === undefined || raw === null) return null;
	return {
		rate: fraction(pick(raw, 'rate')),
		status: status(pick(raw, 'status')),
		target: fraction(pick(raw, 'targetValue')),
		targetCondition: condition(pick(raw, 'targetCondition')),
		numerator: count(pick(raw, numeratorKey)),
		denominator: count(pick(raw, denominatorKey))
	};
}

function odrChannel(raw: unknown, channel: 'AFN' | 'MFN'): OdrChannel | null {
	const base = rateMetric(raw, 'orderWithDefects', 'orderCount');
	if (!base) return null;
	return {
		...base,
		channel,
		claims: count(pick(raw, 'claims')),
		chargebacks: count(pick(raw, 'chargebacks')),
		negativeFeedback: count(pick(raw, 'negativeFeedback'))
	};
}

export function normalizePerformanceReport(
	report: unknown,
	meta: { capturedAt: Date; reportId?: string | null }
): PerformanceSnapshot {
	const statuses = new Map<string, AccountStatus>();
	const rawStatuses = pick(report, 'accountStatuses');
	if (Array.isArray(rawStatuses)) {
		for (const s of rawStatuses) {
			const mp = pick(s, 'marketplaceId');
			const st = normalizeAccountStatus(pick(s, 'status'));
			if (typeof mp === 'string' && st) statuses.set(mp, st);
		}
	}

	const marketplaces: MarketplacePerformance[] = [];
	const rawMetrics = pick(report, 'performanceMetrics');
	const seen = new Set<string>();
	if (Array.isArray(rawMetrics)) {
		for (const m of rawMetrics) {
			const marketplaceId = pick(m, 'marketplaceId');
			if (typeof marketplaceId !== 'string') continue;
			seen.add(marketplaceId);
			const ahr = pick(m, 'accountHealthRating');
			const odrRaw = pick(m, 'orderDefectRate');
			const odr = [odrChannel(pick(odrRaw, 'afn'), 'AFN'), odrChannel(pick(odrRaw, 'mfn'), 'MFN')].filter(
				(c): c is OdrChannel => c !== null
			);
			const policy: Record<string, PolicyMetric> = {};
			for (const cat of POLICY_CATEGORIES) {
				const p = pick(m, cat);
				if (p === undefined || p === null) continue;
				policy[cat] = { count: num(pick(p, 'defectsCount')), status: status(pick(p, 'status')) };
			}
			const ahrStatusRaw = pick(ahr, 'ahrStatus', 'accountHealthRatingStatus');
			marketplaces.push({
				marketplaceId,
				accountStatus: statuses.get(marketplaceId) ?? null,
				ahrScore: num(pick(ahr, 'ahrScore')),
				ahrStatus: typeof ahrStatusRaw === 'string' ? ahrStatusRaw : null,
				odr,
				lsr: rateMetric(pick(m, 'lateShipmentRate'), 'lateShipmentCount', 'orderCount'),
				pfcr: rateMetric(pick(m, 'preFulfillmentCancellationRate'), 'cancellationCount', 'orderCount'),
				vtr: rateMetric(pick(m, 'validTrackingRate'), 'validTrackingCount', 'shipmentCount'),
				otdr: rateMetric(pick(m, 'onTimeDeliveryRate'), 'onTimeDeliveryCount', 'shipmentCountWithValidTracking'),
				policy
			});
		}
	}
	// Marketplaces that only appear in accountStatuses still matter (status without metrics).
	for (const [marketplaceId, accountStatus] of statuses) {
		if (seen.has(marketplaceId)) continue;
		marketplaces.push({
			marketplaceId, accountStatus, ahrScore: null, ahrStatus: null, odr: [],
			lsr: null, pfcr: null, vtr: null, otdr: null, policy: {}
		});
	}

	return { capturedAt: meta.capturedAt.toISOString(), reportId: meta.reportId ?? null, marketplaces };
}

/** AFN vs MFN order mix across marketplaces — decides FBA vs FBM suspension. */
export function fulfillmentModel(snapshot: PerformanceSnapshot | null | undefined): 'FBA' | 'FBM' | 'MIXED' | 'UNKNOWN' {
	if (!snapshot) return 'UNKNOWN';
	let afn = 0;
	let mfn = 0;
	for (const m of snapshot.marketplaces) {
		for (const c of m.odr) {
			if (c.denominator === null) continue;
			if (c.channel === 'AFN') afn += c.denominator;
			else mfn += c.denominator;
		}
	}
	const total = afn + mfn;
	if (total === 0) return 'UNKNOWN';
	const afnShare = afn / total;
	if (afnShare >= 0.9) return 'FBA';
	if (afnShare <= 0.1) return 'FBM';
	return 'MIXED';
}
