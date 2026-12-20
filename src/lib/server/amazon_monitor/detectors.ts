/**
 * Issue detectors — PURE functions from normalized Amazon data to findings.
 * No I/O, no clock reads (pass `now`), so every rule is unit-tested.
 *
 * Output is one DetectedFinding per (issue type, subject). Subjects:
 *   'ACCOUNT'                 account-level types (status, claims, chargebacks)
 *   '<marketplaceId>'         metric/listing types per marketplace
 *   '<marketplaceId>:<cat>'   policy violations per category
 * Per-item detail (orders, SKUs) goes into `items`, which the scan merges into
 * the active finding — so 40 new claims are ONE finding / ONE case with 40
 * items, not 40 cases.
 *
 * Confidence: 'high' only when Amazon gave an explicit signal (status change,
 * metric status BAD / over target, enforcement action, a charged claim).
 * Everything inferred is 'low' and never opens a Case on its own.
 */
import {
	AHR_BANDS,
	AHR_DROP_TIERS,
	PERFORMANCE_TARGETS,
	POLICY_CATEGORY_IMPACT,
	type IssueTypeKey,
	type Severity,
	type SourceKey
} from './catalog';
import { POLICY_LABELS, fulfillmentModel, type MarketplacePerformance, type PerformanceSnapshot, type RateMetric } from './performance';
import { ACCOUNT_STATUS_RANK, type AccountStatus } from './spn-types';
import { marketplaceIdToCode } from '../spapi_reports';
import type { IssueReason } from './issue-events';

export interface ListingIssueItem {
	marketplaceId: string;
	sku: string;
	asin: string | null;
	productName: string | null;
	issues: {
		code: string;
		message: string;
		severity: 'ERROR' | 'WARNING' | 'INFO';
		categories: string[];
		enforcementActions: string[];
		exemption: string | null;
	}[];
}

export interface FinanceItem {
	orderId: string | null;
	postedDate: string | null;
	amount: number | null;
	currency: string | null;
	marketplace: string | null;
}

export interface EvidenceItem {
	/** Stable key used to merge items across runs (order id, SKU…). */
	key: string;
	[field: string]: unknown;
}

export interface DetectedFinding {
	/** Why this was raised: the rule, the observed value and the threshold. Stored with the issue history. */
	reason: IssueReason;
	issueType: IssueTypeKey;
	subjectKey: string;
	severity: Severity;
	confidence: 'high' | 'low';
	title: string;
	summary: string;
	items: EvidenceItem[];
	evidence: Record<string, unknown>;
	sources: SourceKey[];
	/** For deactivation / at-risk: Amazon's change time + 48h. */
	expediteBy: string | null;
}

export interface DetectionInput {
	now: Date;
	/** Latest ACCOUNT_STATUS_CHANGED for the store (whole account). */
	spnAccountStatus?: { current: AccountStatus; previous: AccountStatus | null; eventTime: string | null } | null;
	performance?: PerformanceSnapshot | null;
	previousPerformance?: PerformanceSnapshot | null;
	/** Listing issues from this run's scan; null/undefined = not scanned (do not resolve listing findings). */
	listingIssues?: ListingIssueItem[] | null;
	participations?: { marketplaceId: string; isParticipating: boolean; hasSuspendedListings: boolean }[] | null;
	/** New finance events since the last cursor; null = not fetched. */
	financeEvents?: { guaranteeClaims: FinanceItem[]; chargebacks: FinanceItem[] } | null;
	/** Earlier violation findings for repeat detection. */
	violationHistory?: { marketplaceId: string; category: string; at: string }[];
	repeatWindowDays: number;
}

export interface DetectionResult {
	findings: DetectedFinding[];
	/** Condition types whose inputs were present — active findings of these types that were NOT re-detected are resolved. */
	evaluated: IssueTypeKey[];
}

const BLOCKING_ACTIONS = new Set(['LISTING_SUPPRESSED', 'CATALOG_ITEM_REMOVED', 'SEARCH_SUPPRESSED']);
const MAX_ITEMS = 50;
const H48 = 48 * 3600 * 1000;

function mp(id: string): string {
	return marketplaceIdToCode(id) ?? id;
}

function pct(v: number | null): string {
	return v === null ? 'n/a' : `${(v * 100).toFixed(2)}%`;
}

// ─── Account status ───────────────────────────────────────────────────────

/**
 * The account status to act on: the SPN notification when it is newer than
 * the report (it may already say NORMAL again), else the worst marketplace
 * status in the report.
 */
export function effectiveAccountStatus(
	spn: DetectionInput['spnAccountStatus'],
	perf: PerformanceSnapshot | null | undefined
): { status: AccountStatus | null; source: SourceKey; changedAt: string | null; fromSpn: boolean } {
	const spnIsNewer = !!spn && (!perf || !spn.eventTime || Date.parse(spn.eventTime) >= Date.parse(perf.capturedAt));
	if (spn && spnIsNewer) return { status: spn.current, source: 'SPN_ACCOUNT_STATUS_CHANGED', changedAt: spn.eventTime, fromSpn: true };
	let worst: AccountStatus | null = null;
	for (const m of perf?.marketplaces ?? []) {
		if (m.accountStatus && (worst === null || ACCOUNT_STATUS_RANK[m.accountStatus] > ACCOUNT_STATUS_RANK[worst])) worst = m.accountStatus;
	}
	return { status: worst, source: 'REPORT_SELLER_PERFORMANCE', changedAt: perf?.capturedAt ?? null, fromSpn: false };
}

function detectAccountStatus(input: DetectionInput, out: DetectedFinding[], evaluated: Set<IssueTypeKey>): AccountStatus | null {
	const perf = input.performance ?? null;
	const spn = input.spnAccountStatus ?? null;
	const reportStatuses = (perf?.marketplaces ?? [])
		.filter((m) => m.accountStatus)
		.map((m) => ({ marketplaceId: m.marketplaceId, status: m.accountStatus as AccountStatus }));

	if (!spn && reportStatuses.length === 0 && !perf) return null;
	for (const t of ['ACCOUNT_AT_RISK', 'SUSPENDED_ACCOUNT', 'FBA_ACCOUNT_SUSPENSION', 'FBM_ACCOUNT_SUSPENSION'] as const) evaluated.add(t);

	const eff = effectiveAccountStatus(spn, perf);
	const status = eff.status;
	const source = eff.source;
	const changedAt = eff.changedAt ?? input.now.toISOString();
	const spnIsNewer = eff.fromSpn;

	const affected = reportStatuses.filter((s) => s.status !== 'NORMAL').map((s) => `${mp(s.marketplaceId)}: ${s.status}`);
	const ahr = (perf?.marketplaces ?? []).map((m) => ({ marketplace: mp(m.marketplaceId), score: m.ahrScore, status: m.ahrStatus }));
	const evidence = {
		accountStatus: status,
		previousStatus: spnIsNewer ? spn?.previous ?? null : null,
		statusSource: source,
		statusChangedAt: changedAt,
		marketplaceStatuses: reportStatuses.map((s) => ({ marketplace: mp(s.marketplaceId), status: s.status })),
		accountHealthRating: ahr
	};
	const expediteBy = new Date(Date.parse(changedAt) + H48).toISOString();

	if (status === 'DEACTIVATED') {
		const model = fulfillmentModel(perf);
		const type: IssueTypeKey = model === 'FBA' ? 'FBA_ACCOUNT_SUSPENSION' : model === 'FBM' ? 'FBM_ACCOUNT_SUSPENSION' : 'SUSPENDED_ACCOUNT';
		out.push({
			issueType: type, subjectKey: 'ACCOUNT', severity: 'critical', confidence: 'high',
			title: 'Amazon deactivated the selling account',
			summary: `Account status is DEACTIVATED (${source === 'SPN_ACCOUNT_STATUS_CHANGED' ? 'notification' : 'Account Health report'}, ${changedAt}). Fulfilment model: ${model}.${affected.length ? ` Marketplaces: ${affected.join(', ')}.` : ''} Expedited appeal window ends ${expediteBy}.`,
			items: [], evidence: { ...evidence, fulfillmentModel: model }, sources: [source, 'REPORT_SELLER_PERFORMANCE'], expediteBy,
			reason: { rule: 'account_status_deactivated', detail: `Amazon reports the account status as DEACTIVATED (via ${source === 'SPN_ACCOUNT_STATUS_CHANGED' ? 'an account status notification' : 'the Account Health report'}).`, observed: status, threshold: 'any status other than NORMAL' }
		});
		return status;
	}

	const lowestAhr = ahr.map((a) => a.score).filter((s): s is number => s !== null).sort((a, b) => a - b)[0] ?? null;
	if (status === 'AT_RISK') {
		out.push({
			issueType: 'ACCOUNT_AT_RISK', subjectKey: 'ACCOUNT', severity: 'critical', confidence: 'high',
			title: 'Account is at risk of deactivation',
			summary: `Account status is AT_RISK (${source === 'SPN_ACCOUNT_STATUS_CHANGED' ? 'notification' : 'Account Health report'}, ${changedAt}).${affected.length ? ` Marketplaces: ${affected.join(', ')}.` : ''}${lowestAhr !== null ? ` Lowest AHR: ${lowestAhr}.` : ''}`,
			items: [], evidence, sources: [source], expediteBy,
			reason: { rule: 'account_status_at_risk', detail: `Amazon reports the account status as AT_RISK (via ${source === 'SPN_ACCOUNT_STATUS_CHANGED' ? 'an account status notification' : 'the Account Health report'}).`, observed: status, threshold: 'any status other than NORMAL' }
		});
	} else if (lowestAhr !== null && lowestAhr < AHR_BANDS.atRiskBelow) {
		// Status says NORMAL but the score is in Amazon's at-risk band — inferred, review only.
		out.push({
			issueType: 'ACCOUNT_AT_RISK', subjectKey: 'ACCOUNT', severity: 'high', confidence: 'low',
			title: `Account Health Rating ${lowestAhr} is in the at-risk band`,
			summary: `AHR ${lowestAhr} is below ${AHR_BANDS.atRiskBelow} while the reported account status is ${status ?? 'unknown'}.`,
			items: [], evidence, sources: ['REPORT_SELLER_PERFORMANCE'], expediteBy: null,
			reason: { rule: 'ahr_in_at_risk_band', detail: `The Account Health Rating is below Amazon's at-risk band while the reported status is ${status ?? 'unknown'}. This is our inference, not an Amazon status.`, observed: lowestAhr, threshold: `below ${AHR_BANDS.atRiskBelow}` }
		});
	}
	return status;
}

// ─── Performance metrics (ODR / LSR / PFCR / VTR) ─────────────────────────

type Verdict = 'breach' | 'warn' | 'ok' | 'unknown';

function judge(m: RateMetric | null, fallback: { max?: number; min?: number; warnAt: number }): Verdict {
	if (!m) return 'unknown';
	if (m.status === 'BAD') return 'breach';
	if (m.rate === null) return m.status === 'GOOD' ? 'ok' : 'unknown';
	const higherIsWorse = m.targetCondition ? m.targetCondition === 'LESS_THAN' : fallback.max !== undefined;
	const target = m.target ?? (higherIsWorse ? fallback.max : fallback.min) ?? null;
	if (target === null) return 'unknown';
	if (higherIsWorse ? m.rate >= target : m.rate <= target) return 'breach';
	if (higherIsWorse ? m.rate >= fallback.warnAt : m.rate <= fallback.warnAt) return 'warn';
	return 'ok';
}

function previousMarketplace(input: DetectionInput, marketplaceId: string): MarketplacePerformance | null {
	return input.previousPerformance?.marketplaces.find((m) => m.marketplaceId === marketplaceId) ?? null;
}

function detectMetrics(input: DetectionInput, out: DetectedFinding[], evaluated: Set<IssueTypeKey>): void {
	const perf = input.performance;
	if (!perf) return;
	for (const t of ['ODR', 'LSR', 'PFCR', 'VTR'] as const) evaluated.add(t);

	for (const m of perf.marketplaces) {
		const prev = previousMarketplace(input, m.marketplaceId);
		const code = mp(m.marketplaceId);

		// ODR — worst channel
		const odrJudged = m.odr.map((c) => ({ c, v: judge(c, PERFORMANCE_TARGETS.odr) }));
		const worst = odrJudged.find((x) => x.v === 'breach') ?? odrJudged.find((x) => x.v === 'warn');
		if (worst) {
			const c = worst.c;
			const prevC = prev?.odr.find((p) => p.channel === c.channel) ?? null;
			out.push({
				issueType: 'ODR', subjectKey: m.marketplaceId,
				severity: worst.v === 'breach' ? 'high' : 'low', confidence: worst.v === 'breach' ? 'high' : 'low',
				title: `${code} Order Defect Rate ${pct(c.rate)} (${c.channel})${worst.v === 'warn' ? ' — approaching target' : ''}`,
				summary: `ODR ${pct(c.rate)} vs target ${pct(c.target ?? PERFORMANCE_TARGETS.odr.max)} on ${c.denominator ?? '?'} orders: ${c.negativeFeedback ?? '?'} negative feedback, ${c.claims ?? '?'} A-to-z claims, ${c.chargebacks ?? '?'} chargebacks. Previous report: ${pct(prevC?.rate ?? null)}.`,
				items: [], evidence: { marketplace: code, channels: m.odr, previous: prev?.odr ?? null },
				sources: ['REPORT_SELLER_PERFORMANCE'], expediteBy: null,
				reason: {
					rule: worst.v === 'breach' ? 'odr_above_target' : 'odr_near_target',
					detail: `Order Defect Rate (${c.channel}) is ${worst.v === 'breach' ? 'at or above' : 'close to'} Amazon's target in the Account Health report.`,
					observed: c.rate, threshold: c.target ?? PERFORMANCE_TARGETS.odr.max
				}
			});
		}

		const simple: { type: IssueTypeKey; metric: RateMetric | null; prevMetric: RateMetric | null; target: { max?: number; min?: number; warnAt: number }; name: string }[] = [
			{ type: 'LSR', metric: m.lsr, prevMetric: prev?.lsr ?? null, target: PERFORMANCE_TARGETS.lsr, name: 'Late Shipment Rate' },
			{ type: 'PFCR', metric: m.pfcr, prevMetric: prev?.pfcr ?? null, target: PERFORMANCE_TARGETS.pfcr, name: 'Pre-fulfillment Cancel Rate' },
			{ type: 'VTR', metric: m.vtr, prevMetric: prev?.vtr ?? null, target: PERFORMANCE_TARGETS.vtr, name: 'Valid Tracking Rate' }
		];
		for (const s of simple) {
			const v = judge(s.metric, s.target);
			if (v !== 'breach' && v !== 'warn') continue;
			const metric = s.metric as RateMetric;
			const fallbackTarget = 'max' in s.target ? s.target.max : s.target.min;
			out.push({
				issueType: s.type, subjectKey: m.marketplaceId,
				severity: v === 'breach' ? 'high' : 'low', confidence: v === 'breach' ? 'high' : 'low',
				title: `${code} ${s.name} ${pct(metric.rate)}${v === 'warn' ? ' — approaching target' : ''}`,
				summary: `${s.name} ${pct(metric.rate)} vs target ${pct(metric.target ?? fallbackTarget ?? null)} (${metric.numerator ?? '?'} of ${metric.denominator ?? '?'}). Previous report: ${pct(s.prevMetric?.rate ?? null)}.`,
				items: [], evidence: { marketplace: code, metric, previous: s.prevMetric },
				sources: ['REPORT_SELLER_PERFORMANCE'], expediteBy: null,
				reason: {
					rule: `${s.type.toLowerCase()}_${v === 'breach' ? 'breach' : 'near_target'}`,
					detail: `${s.name} is ${v === 'breach' ? 'past' : 'close to'} Amazon's target in the Account Health report.`,
					observed: metric.rate, threshold: metric.target ?? fallbackTarget ?? null
				}
			});
		}
	}
}

// ─── A-to-z claims & chargebacks ──────────────────────────────────────────

function sumOdr(perf: PerformanceSnapshot | null | undefined, field: 'claims' | 'chargebacks'): number | null {
	if (!perf) return null;
	let total = 0;
	let any = false;
	for (const m of perf.marketplaces) for (const c of m.odr) if (c[field] !== null) { total += c[field] as number; any = true; }
	return any ? total : null;
}

function financeItems(items: FinanceItem[], kind: string): EvidenceItem[] {
	return items.map((i) => ({
		key: `${kind}:${i.orderId ?? 'no-order'}:${i.postedDate ?? ''}:${i.amount ?? ''}`,
		orderId: i.orderId, postedDate: i.postedDate, amount: i.amount, currency: i.currency, marketplace: i.marketplace
	}));
}

function detectFinance(input: DetectionInput, out: DetectedFinding[]): void {
	const defs = [
		{ type: 'AZ_CLAIMS' as const, field: 'claims' as const, items: input.financeEvents?.guaranteeClaims ?? null, noun: 'A-to-z claim' },
		{ type: 'CHARGEBACK' as const, field: 'chargebacks' as const, items: input.financeEvents?.chargebacks ?? null, noun: 'chargeback' }
	];
	for (const d of defs) {
		const now = sumOdr(input.performance, d.field);
		const before = sumOdr(input.previousPerformance, d.field);
		const inWindow = { current: now, previous: before };
		if (d.items && d.items.length > 0) {
			const items = financeItems(d.items, d.type).slice(0, MAX_ITEMS);
			const total = d.items.reduce((s, i) => s + Math.abs(i.amount ?? 0), 0);
			out.push({
				issueType: d.type, subjectKey: 'ACCOUNT', severity: 'high', confidence: 'high',
				title: `${d.items.length} new ${d.noun}${d.items.length === 1 ? '' : 's'} charged`,
				summary: `${d.items.length} ${d.noun}(s) posted in Finances, ${total.toFixed(2)} ${d.items[0].currency ?? ''} in total. In the current ODR window: ${now ?? '?'} (previous report ${before ?? '?'}).`,
				items, evidence: { itemsTotal: d.items.length, odrWindow: inWindow },
				sources: ['FINANCES', 'REPORT_SELLER_PERFORMANCE'], expediteBy: null,
				reason: { rule: `${d.type.toLowerCase()}_charged`, detail: `Finances shows ${d.items.length} new ${d.noun}(s) posted since the last check.`, observed: d.items.length, threshold: 'any new posting' }
			});
		} else if (now !== null && before !== null && now > before) {
			out.push({
				issueType: d.type, subjectKey: 'ACCOUNT', severity: 'medium', confidence: 'low',
				title: `${d.noun[0].toUpperCase()}${d.noun.slice(1)}s in the ODR window rose from ${before} to ${now}`,
				summary: `The Account Health report counts ${now} ${d.noun}s (was ${before}); nothing charged in Finances yet — likely still open.`,
				items: [{ key: `${d.type}:odr:${input.performance?.capturedAt}`, current: now, previous: before }],
				evidence: { odrWindow: inWindow }, sources: ['REPORT_SELLER_PERFORMANCE'], expediteBy: null,
				reason: { rule: `${d.type.toLowerCase()}_count_rose`, detail: `The ${d.noun} count in the Account Health report rose between two reports; Finances has not posted it yet.`, observed: now, threshold: `previous report: ${before}` }
			});
		}
	}
}

// ─── Policy violations (tiered) ───────────────────────────────────────────

type Tier = Severity | 'none';

export function violationTier(args: {
	category: string;
	ahrBefore: number | null;
	ahrAfter: number | null;
	accountStatus: AccountStatus | null;
}): { tier: Tier; basis: 'account_status' | 'ahr_band' | 'ahr_drop' | 'category' } {
	if (args.accountStatus === 'AT_RISK' || args.accountStatus === 'DEACTIVATED') return { tier: 'critical', basis: 'account_status' };
	if (args.ahrAfter !== null && args.ahrAfter < AHR_BANDS.criticalBelow) return { tier: 'critical', basis: 'ahr_band' };
	if (args.ahrBefore !== null && args.ahrAfter !== null) {
		const drop = args.ahrBefore - args.ahrAfter;
		if (drop >= AHR_DROP_TIERS.critical) return { tier: 'critical', basis: 'ahr_drop' };
		if (drop >= AHR_DROP_TIERS.high) return { tier: 'high', basis: 'ahr_drop' };
		if (drop >= AHR_DROP_TIERS.medium) return { tier: 'medium', basis: 'ahr_drop' };
		if (drop > 0) return { tier: 'low', basis: 'ahr_drop' };
		return { tier: 'none', basis: 'ahr_drop' };
	}
	return { tier: POLICY_CATEGORY_IMPACT[args.category] ?? 'low', basis: 'category' };
}

export function violationIssueType(tier: Tier, repeat: boolean): IssueTypeKey {
	switch (tier) {
		case 'critical': return 'VIOLATION_HIGH_CRITICAL';
		case 'high': return repeat ? 'VIOLATION_HIGH_REPEAT' : 'VIOLATION_HIGH_IMPACT';
		case 'medium': return repeat ? 'VIOLATION_MEDIUM_REPEAT' : 'VIOLATION_MEDIUM_IMPACT';
		case 'low': return repeat ? 'VIOLATION_LOW_REPEAT' : 'VIOLATION_LOW_IMPACT';
		default: return 'VIOLATION_NO_IMPACT';
	}
}

function detectViolations(input: DetectionInput, accountStatus: AccountStatus | null, out: DetectedFinding[]): void {
	const perf = input.performance;
	if (!perf) return;
	const windowStart = input.now.getTime() - input.repeatWindowDays * 86_400_000;
	// Only violations recorded BEFORE this report count as history — otherwise the
	// finding this very report produced on the previous hourly run would make it a "repeat".
	const reportAt = Date.parse(perf.capturedAt);

	for (const m of perf.marketplaces) {
		const prev = previousMarketplace(input, m.marketplaceId);
		// No earlier report for this marketplace → these counts are pre-existing (baseline).
		const baseline = !prev;
		for (const [category, metric] of Object.entries(m.policy)) {
			const after = metric.count;
			if (after === null || after <= 0) continue;
			const before = prev ? (prev.policy[category]?.count ?? 0) : 0;
			if (after <= before) continue;

			const { tier, basis } = violationTier({ category, ahrBefore: prev?.ahrScore ?? null, ahrAfter: m.ahrScore, accountStatus });
			const repeat = (input.violationHistory ?? []).some((h) => {
				const at = Date.parse(h.at);
				return h.marketplaceId === m.marketplaceId && h.category === category && at >= windowStart && at < reportAt;
			});
			const type = violationIssueType(tier, repeat);
			const label = POLICY_LABELS[category] ?? category;
			// Baseline = pre-existing violations → never auto-cased.
			const confidence: 'high' | 'low' = !baseline && (basis === 'account_status' || basis === 'ahr_drop' || basis === 'ahr_band') ? 'high' : 'low';
			out.push({
				issueType: type, subjectKey: `${m.marketplaceId}:${category}`,
				severity: tier === 'none' ? 'low' : tier, confidence,
				title: `${mp(m.marketplaceId)} ${label}: ${before} → ${after}${repeat ? ' (repeat)' : ''}`,
				summary: `${after - before} new ${label.toLowerCase()} (${before} → ${after}). Tier ${tier} from ${basis.replace('_', ' ')}; AHR ${prev?.ahrScore ?? '?'} → ${m.ahrScore ?? '?'}.${repeat ? ` Same category within ${input.repeatWindowDays} days.` : ''}${baseline ? ' First report for this marketplace — treated as pre-existing.' : ''}`,
				items: [{ key: `${category}:${after}:${perf.capturedAt}`, category, before, after, reportAt: perf.capturedAt }],
				evidence: {
					marketplace: mp(m.marketplaceId), category, label, before, after, tier, tierBasis: basis, repeat, baseline,
					ahrBefore: prev?.ahrScore ?? null, ahrAfter: m.ahrScore, accountStatus, categoryStatus: metric.status
				},
				sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'], expediteBy: null,
				reason: {
					rule: 'policy_violation_count_rose',
					detail: `The ${label.toLowerCase()} count rose between two Account Health reports. The impact tier (${tier}) is our estimate from ${basis.replace('_', ' ')}; Amazon does not give one.`,
					observed: after, threshold: `previous report: ${before}`
				}
			});
		}
	}
}

// ─── Listings ─────────────────────────────────────────────────────────────

function detectListings(input: DetectionInput, out: DetectedFinding[], evaluated: Set<IssueTypeKey>): void {
	const scanned = input.listingIssues;
	const blockedByMarketplace = new Map<string, EvidenceItem[]>();
	const brandByMarketplace = new Map<string, EvidenceItem[]>();

	if (scanned) {
		evaluated.add('BLOCKED_LISTING');
		evaluated.add('BRAND_REINSTATEMENT_UNGATING');
		for (const item of scanned) {
			const blocking = item.issues.filter(
				(i) => i.enforcementActions.some((a) => BLOCKING_ACTIONS.has(a)) && i.exemption !== 'EXEMPT' && i.exemption !== 'EXEMPT_UNTIL_EXPIRY_DATE'
			);
			const ev: EvidenceItem = {
				key: `${item.marketplaceId}:${item.sku}`, sku: item.sku, asin: item.asin, productName: item.productName,
				issues: (blocking.length ? blocking : item.issues).slice(0, 5).map((i) => ({ code: i.code, message: i.message.slice(0, 300), severity: i.severity, enforcementActions: i.enforcementActions }))
			};
			if (blocking.length) {
				const list = blockedByMarketplace.get(item.marketplaceId) ?? [];
				list.push(ev);
				blockedByMarketplace.set(item.marketplaceId, list);
			}
			const brandish = item.issues.some(
				(i) => i.severity === 'ERROR' && /\bbrand\b/i.test(i.message) && (i.categories.includes('QUALIFICATION_REQUIRED') || /approv|restrict|gated/i.test(i.message))
			);
			if (brandish) {
				const list = brandByMarketplace.get(item.marketplaceId) ?? [];
				list.push(ev);
				brandByMarketplace.set(item.marketplaceId, list);
			}
		}
	}

	for (const [marketplaceId, items] of blockedByMarketplace) {
		out.push({
			issueType: 'BLOCKED_LISTING', subjectKey: marketplaceId, severity: 'high', confidence: 'high',
			title: `${items.length} blocked listing${items.length === 1 ? '' : 's'} on ${mp(marketplaceId)}`,
			summary: `Amazon reports enforcement (suppressed / removed / search-suppressed) on ${items.length} SKU(s): ${items.slice(0, 5).map((i) => i.sku).join(', ')}${items.length > 5 ? ', …' : ''}.`,
			items: items.slice(0, MAX_ITEMS), evidence: { marketplace: mp(marketplaceId), itemsTotal: items.length },
			sources: ['LISTINGS_ITEMS'], expediteBy: null,
			reason: { rule: 'listing_enforcement_action', detail: 'The Listings Items API returned an enforcement action (suppressed, removed or search-suppressed) on these SKUs.', observed: items.length, threshold: 'any blocking enforcement action' }
		});
	}
	for (const [marketplaceId, items] of brandByMarketplace) {
		out.push({
			issueType: 'BRAND_REINSTATEMENT_UNGATING', subjectKey: marketplaceId, severity: 'medium', confidence: 'low',
			title: `${items.length} listing${items.length === 1 ? '' : 's'} with brand approval issues on ${mp(marketplaceId)}`,
			summary: 'Listing errors mention brand approval / restriction — confirm with getListingsRestrictions before opening a case.',
			items: items.slice(0, MAX_ITEMS), evidence: { marketplace: mp(marketplaceId), itemsTotal: items.length },
			sources: ['LISTINGS_ITEMS'], expediteBy: null,
			reason: { rule: 'listing_brand_approval_text', detail: 'Listing error messages mention brand approval or restriction. This is inferred from the message text and should be confirmed.', observed: items.length, threshold: 'ERROR message mentions brand approval' }
		});
	}

	// Participation flag as a fallback when the listing scan found nothing for that marketplace.
	for (const p of input.participations ?? []) {
		if (!p.hasSuspendedListings || blockedByMarketplace.has(p.marketplaceId)) continue;
		out.push({
			issueType: 'BLOCKED_LISTING', subjectKey: p.marketplaceId, severity: 'medium', confidence: 'low',
			title: `Amazon flags suspended listings on ${mp(p.marketplaceId)}`,
			summary: `getMarketplaceParticipations reports hasSuspendedListings=true${scanned ? ' but the listing scan did not find the SKUs (outside the pages scanned)' : ''}.`,
			items: [], evidence: { marketplace: mp(p.marketplaceId), participation: p },
			sources: ['SELLERS_PARTICIPATIONS'], expediteBy: null,
			reason: { rule: 'participation_has_suspended_listings', detail: 'getMarketplaceParticipations reports hasSuspendedListings=true for this marketplace.', observed: true, threshold: 'hasSuspendedListings = false' }
		});
	}
}

// ─── Entry point ──────────────────────────────────────────────────────────

export function detectFindings(input: DetectionInput): DetectionResult {
	const out: DetectedFinding[] = [];
	const evaluated = new Set<IssueTypeKey>();
	const accountStatus = detectAccountStatus(input, out, evaluated);
	detectMetrics(input, out, evaluated);
	detectFinance(input, out);
	detectViolations(input, accountStatus, out);
	detectListings(input, out, evaluated);

	// Never two findings for the same (type, subject) — keep the more severe one.
	const byKey = new Map<string, DetectedFinding>();
	const rank = { low: 1, medium: 2, high: 3, critical: 4 } as const;
	for (const f of out) {
		const k = `${f.issueType}|${f.subjectKey}`;
		const prev = byKey.get(k);
		if (!prev || rank[f.severity] > rank[prev.severity] || (f.confidence === 'high' && prev.confidence === 'low')) byKey.set(k, f);
	}
	return { findings: [...byKey.values()], evaluated: [...evaluated] };
}
