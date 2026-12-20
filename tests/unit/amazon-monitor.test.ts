import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canAffectCustomers, canCreateCases, canWriteSalesforce, manualCheckConfig, parseMonitorConfig, storeAllowed, validateMonitorConfig } from '$lib/server/amazon_monitor/config';
import { ISSUE_TYPES, SOURCES, issueType } from '$lib/server/amazon_monitor/catalog';
import { parseNotificationMessage, readAccountStatusChange, normalizeAccountStatus } from '$lib/server/amazon_monitor/spn-types';
import { fulfillmentModel, normalizePerformanceReport, type PerformanceSnapshot } from '$lib/server/amazon_monitor/performance';
import { detectFindings, violationIssueType, violationTier, type DetectionInput } from '$lib/server/amazon_monitor/detectors';
import { mergeFinding, qualifiesForCase, type StoredFinding } from '$lib/server/amazon_monitor/findings';
import { authorizationRenewal, classifyProbeError, nextSpapiHealth, spnEvent, spnHealthFrom } from '$lib/server/amazon_monitor/connection-health';
import { buildCasePayload, buildCaseDescription, type CaseContext } from '$lib/server/amazon_monitor/case-builder';
import { batchResult } from '$lib/server/amazon_monitor/jobs';
import { SF_CASE_FIELDS } from '$lib/server/amazon_monitor/sf-schema';
import { diffIssue } from '$lib/server/amazon_monitor/issue-events';

const US = 'ATVPDKIKX0DER';
const NOW = new Date('2026-11-20T12:00:00Z');

// ─── Config ───────────────────────────────────────────────────────────────

describe('config is safe by default', () => {
	it('everything is off with an empty environment', () => {
		const c = parseMonitorConfig({});
		expect(c.enabled).toBe(false);
		expect(c.dryRun).toBe(true);
		expect(c.createCases).toBe(false);
		expect(c.syncSalesforce).toBe(false);
		expect(c.spn.enabled).toBe(false);
		expect(canWriteSalesforce(c)).toBe(false);
		expect(canCreateCases(c)).toBe(false);
	});
	it('without CUSTOMER_FACING nothing a customer sees can change, whatever else is on', () => {
		const c = parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_SYNC_SALESFORCE: 'true' });
		expect(c.customerFacing).toBe(false);
		expect(canAffectCustomers(c)).toBe(false);
		expect(canWriteSalesforce(c)).toBe(false);
		expect(canCreateCases(c)).toBe(false);
		expect(validateMonitorConfig(c).join(' ')).toMatch(/CUSTOMER_FACING/);
	});
	it('a manual check is observe-only even when the environment is fully live', () => {
		const live = parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CUSTOMER_FACING: 'true', SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_SYNC_SALESFORCE: 'true' });
		const m = manualCheckConfig(live, 'store-1');
		expect(canAffectCustomers(m)).toBe(false);
		expect(canCreateCases(m)).toBe(false);
		expect(m.spn.selfHeal).toBe(false);
		expect(m.storeAllowlist).toEqual(['store-1']);
	});
	it('case creation needs every switch', () => {
		expect(canCreateCases(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_CUSTOMER_FACING: 'true' }))).toBe(false);
		expect(canCreateCases(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CUSTOMER_FACING: 'true' }))).toBe(false);
		expect(canCreateCases(parseMonitorConfig({ SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_CUSTOMER_FACING: 'true' }))).toBe(false);
		expect(canCreateCases(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_CUSTOMER_FACING: 'true' }))).toBe(true);
	});
	it('garbage values fall back to the safe default, numbers are clamped', () => {
		const c = parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'yesplease', SPAPI_MONITOR_DRY_RUN: 'nah', SPAPI_MONITOR_MAX_CASES_PER_RUN: '99999', SPAPI_MONITOR_RUN_BUDGET_MS: 'abc' });
		expect(c.enabled).toBe(false);
		expect(c.dryRun).toBe(true);
		expect(c.maxCasesPerRun).toBe(200);
		expect(c.runBudgetMs).toBe(45_000);
	});
	it('auto-case types: catalog default, "none", explicit list ignoring unknown keys', () => {
		const def = parseMonitorConfig({});
		expect(def.autoCaseTypes.has('ACCOUNT_AT_RISK')).toBe(true);
		expect(def.autoCaseTypes.has('LISTING_OPTIMIZATION')).toBe(false);
		expect(parseMonitorConfig({ SPAPI_MONITOR_AUTO_CASE_TYPES: 'none' }).autoCaseTypes.size).toBe(0);
		const only = parseMonitorConfig({ SPAPI_MONITOR_AUTO_CASE_TYPES: 'ODR, NOPE ,LSR' }).autoCaseTypes;
		expect([...only].sort()).toEqual(['LSR', 'ODR']);
	});
	it('allowlist limits stores', () => {
		const c = parseMonitorConfig({ SPAPI_MONITOR_STORE_ALLOWLIST: 'a, b' });
		expect(storeAllowed(c, 'a')).toBe(true);
		expect(storeAllowed(c, 'z')).toBe(false);
		expect(storeAllowed(parseMonitorConfig({}), 'z')).toBe(true);
	});
	it('validation reports missing SPN destinations per delivery type', () => {
		const p = validateMonitorConfig(parseMonitorConfig({ SPN_ENABLED: 'true', SPN_SQS_QUEUE_URL: 'https://sqs', SPN_SQS_DESTINATION_ID: 'd-sqs' }));
		expect(p.some((x) => x.includes('LISTINGS_ITEM_ISSUES_CHANGE') && x.includes('SPN_EVENTBRIDGE_DESTINATION_ID'))).toBe(true);
		expect(p.some((x) => x.includes('ACCOUNT_STATUS_CHANGED'))).toBe(false);
		expect(validateMonitorConfig(parseMonitorConfig({ SPAPI_MONITOR_CREATE_CASES: 'true', SPAPI_MONITOR_CUSTOMER_FACING: 'true' }))[0]).toMatch(/DRY_RUN/);
	});
});

// ─── Catalog ──────────────────────────────────────────────────────────────

const REQUESTED_LABELS = [
	'A-Z Claims', 'Account at Risk of Deactivation', 'Account Ownership Transfer', 'Ad Suspension', 'Arbitration',
	'Blocked Listing - Reinstate Product Listing', 'Brand Approval (For a Brand)', 'Brand Reinstatement / Ungating', 'Chargeback',
	'Expedited appeal within 48 hours', 'FBA Account Suspension', 'FBA Feedback Removal', 'FBM Account Suspension', 'FBM Feedback Removal',
	'High critical violation', 'High impact violation', 'High repeat violation', 'Medium repeat violation', 'Medium impact violation',
	'Low repeat violation', 'Low impact violation', 'No Impact Violation', 'ODR (Order Defect Rate)', 'LSR (Late Shipment Rate)',
	'PFCR (Pre-fulfilment Cancel Rate)', 'VTR (Valid Tracking Rate)', 'Seller Account Creation', 'Storage Increase for FBA',
	'Suspended Account', 'Trademark Application', 'Vendor central account review', 'Brand Protection', 'Listing Creation',
	'Listing Optimization', 'Private Label Launch', 'A+ Content', 'Video Content'
];

describe('catalog', () => {
	it('covers every requested case type exactly once', () => {
		expect(ISSUE_TYPES.map((t) => t.label).sort()).toEqual([...REQUESTED_LABELS].sort());
		expect(new Set(ISSUE_TYPES.map((t) => t.key)).size).toBe(ISSUE_TYPES.length);
	});
	it('auto-cased types are detectable and reference known sources', () => {
		for (const t of ISSUE_TYPES) {
			for (const s of t.sources) expect(SOURCES[s], `${t.key} → ${s}`).toBeDefined();
			if (t.autoCase) {
				expect(['auto', 'signal']).toContain(t.coverage);
				expect(t.kind).not.toBe('none');
			}
		}
	});
	it('the investigation doc lists every case type', () => {
		const doc = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'spapi-investigation.md'), 'utf8');
		for (const label of REQUESTED_LABELS) expect(doc, label).toContain(label);
	});
});

// ─── SPN parsing ──────────────────────────────────────────────────────────

describe('SPN messages', () => {
	it('parses a camelCase ACCOUNT_STATUS_CHANGED SQS delivery (no seller id)', () => {
		const body = JSON.stringify({
			notificationVersion: '1.0', notificationType: 'ACCOUNT_STATUS_CHANGED', payloadVersion: '2021-01-01', eventTime: '2026-11-20T10:00:00Z',
			payload: { accountStatusChangeNotification: { previousAccountStatus: 'NORMAL', currentAccountStatus: 'AT_RISK' } },
			notificationMetadata: { applicationId: 'app', subscriptionId: 'sub-1', publishTime: '2026-11-20T10:00:01Z', notificationId: 'n-1' }
		});
		const n = parseNotificationMessage(body)!;
		expect(n).toMatchObject({ notificationId: 'n-1', notificationType: 'ACCOUNT_STATUS_CHANGED', subscriptionId: 'sub-1', sellerId: null, transport: 'SQS' });
		expect(readAccountStatusChange(n.payload)).toEqual({ previous: 'NORMAL', current: 'AT_RISK' });
	});
	it('parses a PascalCase envelope and finds a nested seller id', () => {
		const n = parseNotificationMessage(JSON.stringify({
			NotificationType: 'LISTINGS_ITEM_STATUS_CHANGE', EventTime: '2026-11-20T10:00:00Z',
			Payload: { SellerId: 'A1SELLER', Sku: 'SKU-1' },
			NotificationMetadata: { SubscriptionId: 's', NotificationId: 'n-2' }
		}))!;
		expect(n).toMatchObject({ notificationId: 'n-2', sellerId: 'A1SELLER', transport: 'SQS' });
	});
	it('parses an EventBridge event forwarded to SQS', () => {
		const n = parseNotificationMessage(JSON.stringify({
			version: '0', id: 'eb-1', 'detail-type': 'LISTINGS_ITEM_ISSUES_CHANGE', source: 'aws.partner/sellingpartnerapi.amazon.com/x', time: '2026-11-20T10:00:00Z',
			detail: { SellerId: 'A1SELLER', MarketplaceId: US, Sku: 'SKU-9' }
		}))!;
		expect(n).toMatchObject({ notificationId: 'eb-1', notificationType: 'LISTINGS_ITEM_ISSUES_CHANGE', transport: 'EVENTBRIDGE', sellerId: 'A1SELLER' });
	});
	it('rejects junk and treats SUSPENDED as DEACTIVATED', () => {
		expect(parseNotificationMessage('not json')).toBeNull();
		expect(parseNotificationMessage(JSON.stringify({ notificationType: 'X' }))).toBeNull();
		expect(normalizeAccountStatus('suspended')).toBe('DEACTIVATED');
		expect(normalizeAccountStatus('weird')).toBeNull();
	});
});

// ─── Performance report ───────────────────────────────────────────────────

const REPORT = {
	accountStatuses: [{ marketplaceId: US, status: 'NORMAL' }],
	performanceMetrics: [{
		marketplaceId: US,
		accountHealthRating: { ahrStatus: 'GREAT', ahrScore: 320 },
		orderDefectRate: {
			afn: { rate: 0.002, status: 'GOOD', targetValue: 0.01, orderCount: 900, orderWithDefects: { count: 2 }, claims: { count: 1 }, chargebacks: { count: 0 }, negativeFeedback: { count: 1 } },
			mfn: { rate: 1.5, status: 'BAD', targetValue: 0.01, orderCount: 100, orderWithDefects: { count: 2 }, claims: { count: 2 }, chargebacks: { count: 0 }, negativeFeedback: { count: 0 } }
		},
		lateShipmentRate: { rate: 0.05, targetValue: 0.04, targetCondition: 'LESS_THAN', orderCount: 100, lateShipmentCount: 5 },
		validTrackingRate: { rate: 0.97, status: 'GOOD', targetValue: 0.95, targetCondition: 'GREATER_THAN', shipmentCount: 100, validTrackingCount: 97 },
		listingPolicyViolations: { status: 'BAD', defectsCount: 3 }
	}]
};

function perf(overrides: Partial<{ ahr: number | null; status: string; listing: number; capturedAt: string }> = {}): PerformanceSnapshot {
	const r = structuredClone(REPORT) as typeof REPORT;
	if (overrides.status) r.accountStatuses[0].status = overrides.status;
	if (overrides.ahr !== undefined) (r.performanceMetrics[0].accountHealthRating as { ahrScore: number | null }).ahrScore = overrides.ahr;
	if (overrides.listing !== undefined) r.performanceMetrics[0].listingPolicyViolations.defectsCount = overrides.listing;
	return normalizePerformanceReport(r, { capturedAt: new Date(overrides.capturedAt ?? '2026-11-20T06:00:00Z'), reportId: 'r1' });
}

describe('performance report', () => {
	it('normalizes metrics, statuses, counts and percent-style rates', () => {
		const s = perf();
		const m = s.marketplaces[0];
		expect(m.accountStatus).toBe('NORMAL');
		expect(m.ahrScore).toBe(320);
		expect(m.odr.find((c) => c.channel === 'MFN')!.rate).toBeCloseTo(0.015);
		expect(m.odr.find((c) => c.channel === 'AFN')!.claims).toBe(1);
		expect(m.lsr).toMatchObject({ rate: 0.05, numerator: 5, denominator: 100, targetCondition: 'LESS_THAN' });
		expect(m.policy.listingPolicyViolations).toEqual({ count: 3, status: 'BAD' });
		expect(m.pfcr).toBeNull();
	});
	it('decides the fulfilment model from the order mix', () => {
		expect(fulfillmentModel(perf())).toBe('FBA'); // 900 AFN vs 100 MFN
		expect(fulfillmentModel(null)).toBe('UNKNOWN');
	});
});

// ─── Detectors ────────────────────────────────────────────────────────────

const base = (over: Partial<DetectionInput> = {}): DetectionInput => ({ now: NOW, repeatWindowDays: 180, ...over });
const types = (r: ReturnType<typeof detectFindings>) => r.findings.map((f) => f.issueType).sort();

describe('detectors: account status', () => {
	it('AT_RISK notification → critical, high-confidence at-risk finding with a 48h expedite deadline', () => {
		const r = detectFindings(base({ spnAccountStatus: { current: 'AT_RISK', previous: 'NORMAL', eventTime: '2026-11-20T10:00:00Z' } }));
		const f = r.findings.find((x) => x.issueType === 'ACCOUNT_AT_RISK')!;
		expect(f).toMatchObject({ severity: 'critical', confidence: 'high', subjectKey: 'ACCOUNT', expediteBy: '2026-11-22T10:00:00.000Z' });
	});
	it('a newer NORMAL notification supersedes an older AT_RISK report (and lets the finding resolve)', () => {
		const r = detectFindings(base({ performance: perf({ status: 'AT_RISK' }), spnAccountStatus: { current: 'NORMAL', previous: 'AT_RISK', eventTime: '2026-11-20T11:00:00Z' } }));
		expect(r.findings.some((f) => f.issueType === 'ACCOUNT_AT_RISK')).toBe(false);
		expect(r.evaluated).toContain('ACCOUNT_AT_RISK');
	});
	it('DEACTIVATED is filed by fulfilment model', () => {
		expect(types(detectFindings(base({ performance: perf({ status: 'DEACTIVATED' }) })))).toContain('FBA_ACCOUNT_SUSPENSION');
		const unknown = detectFindings(base({ spnAccountStatus: { current: 'DEACTIVATED', previous: 'AT_RISK', eventTime: '2026-11-20T11:00:00Z' } }));
		expect(types(unknown)).toContain('SUSPENDED_ACCOUNT');
	});
	it('AHR in the at-risk band with NORMAL status is review-only', () => {
		const f = detectFindings(base({ performance: perf({ ahr: 150 }) })).findings.find((x) => x.issueType === 'ACCOUNT_AT_RISK')!;
		expect(f.confidence).toBe('low');
	});
});

describe('detectors: metrics, finance, listings', () => {
	it('ODR BAD on MFN and LSR over target are high-confidence breaches; VTR fine', () => {
		const r = detectFindings(base({ performance: perf() }));
		expect(r.findings.find((f) => f.issueType === 'ODR')).toMatchObject({ severity: 'high', confidence: 'high', subjectKey: US });
		expect(r.findings.find((f) => f.issueType === 'LSR')).toMatchObject({ confidence: 'high' });
		expect(r.findings.some((f) => f.issueType === 'VTR')).toBe(false);
	});
	it('charged A-to-z claims → one AZ_CLAIMS finding with an item per claim', () => {
		const r = detectFindings(base({ financeEvents: { guaranteeClaims: [{ orderId: '111', postedDate: '2026-11-19', amount: -25, currency: 'USD', marketplace: 'Amazon.com' }, { orderId: '222', postedDate: '2026-11-19', amount: -40, currency: 'USD', marketplace: 'Amazon.com' }], chargebacks: [] } }));
		const f = r.findings.find((x) => x.issueType === 'AZ_CLAIMS')!;
		expect(f.confidence).toBe('high');
		expect(f.items.map((i) => i.orderId)).toEqual(['111', '222']);
		expect(r.findings.some((x) => x.issueType === 'CHARGEBACK')).toBe(false);
	});
	it('a rising claims count with nothing charged is review-only', () => {
		const prev = perf({ capturedAt: '2026-11-19T06:00:00Z' });
		prev.marketplaces[0].odr[1].claims = 0;
		const f = detectFindings(base({ performance: perf(), previousPerformance: prev })).findings.find((x) => x.issueType === 'AZ_CLAIMS')!;
		expect(f.confidence).toBe('low');
	});
	it('enforced listing issues → BLOCKED_LISTING per marketplace; exempt issues ignored; participation flag as fallback', () => {
		const issue = (action: string, exemption: string | null = null) => ({ code: '18027', message: 'Suppressed', severity: 'ERROR' as const, categories: [], enforcementActions: [action], exemption });
		const r = detectFindings(base({
			listingIssues: [
				{ marketplaceId: US, sku: 'A', asin: 'B0A', productName: 'a', issues: [issue('LISTING_SUPPRESSED')] },
				{ marketplaceId: US, sku: 'B', asin: 'B0B', productName: 'b', issues: [issue('LISTING_SUPPRESSED', 'EXEMPT')] }
			]
		}));
		const f = r.findings.find((x) => x.issueType === 'BLOCKED_LISTING')!;
		expect(f.items.map((i) => i.sku)).toEqual(['A']);
		expect(f.confidence).toBe('high');
		const fallback = detectFindings(base({ participations: [{ marketplaceId: US, isParticipating: true, hasSuspendedListings: true }] }));
		expect(fallback.findings[0]).toMatchObject({ issueType: 'BLOCKED_LISTING', confidence: 'low' });
		expect(fallback.evaluated).not.toContain('BLOCKED_LISTING'); // not scanned → never auto-resolve
	});
});

describe('detectors: violations', () => {
	it('tiers by AHR drop, account status, band, then category', () => {
		expect(violationTier({ category: 'otherPolicyViolations', ahrBefore: 300, ahrAfter: 240, accountStatus: 'NORMAL' })).toEqual({ tier: 'high', basis: 'ahr_drop' });
		expect(violationTier({ category: 'otherPolicyViolations', ahrBefore: 300, ahrAfter: 300, accountStatus: 'NORMAL' }).tier).toBe('none');
		expect(violationTier({ category: 'otherPolicyViolations', ahrBefore: 300, ahrAfter: 290, accountStatus: 'AT_RISK' }).tier).toBe('critical');
		expect(violationTier({ category: 'suspectedIntellectualPropertyViolations', ahrBefore: null, ahrAfter: null, accountStatus: null })).toEqual({ tier: 'high', basis: 'category' });
		expect(violationIssueType('medium', true)).toBe('VIOLATION_MEDIUM_REPEAT');
		expect(violationIssueType('none', true)).toBe('VIOLATION_NO_IMPACT');
	});
	it('first report = baseline (review only); later increase with AHR drop = high confidence; history = repeat', () => {
		const baseline = detectFindings(base({ performance: perf({ listing: 3 }) })).findings.find((f) => f.issueType.startsWith('VIOLATION_'))!;
		expect(baseline.confidence).toBe('low');

		const prev = perf({ listing: 3, ahr: 320, capturedAt: '2026-11-19T06:00:00Z' });
		const cur = perf({ listing: 4, ahr: 260 });
		const fresh = detectFindings(base({ performance: cur, previousPerformance: prev })).findings.find((f) => f.issueType.startsWith('VIOLATION_'))!;
		expect(fresh).toMatchObject({ issueType: 'VIOLATION_HIGH_IMPACT', confidence: 'high', subjectKey: `${US}:listingPolicyViolations` });

		const repeat = detectFindings(base({ performance: cur, previousPerformance: prev, violationHistory: [{ marketplaceId: US, category: 'listingPolicyViolations', at: '2026-10-01T00:00:00Z' }] }));
		expect(types(repeat)).toContain('VIOLATION_HIGH_REPEAT');

		// The finding this same report produced an hour ago is not "history".
		const selfHistory = detectFindings(base({ performance: cur, previousPerformance: prev, violationHistory: [{ marketplaceId: US, category: 'listingPolicyViolations', at: '2026-11-20T11:00:00Z' }] }));
		expect(types(selfHistory)).toContain('VIOLATION_HIGH_IMPACT');
		expect(types(selfHistory)).not.toContain('VIOLATION_HIGH_REPEAT');
	});
	it('a category that is new since the previous report is still detected', () => {
		const prev = perf({ ahr: 320, capturedAt: '2026-11-19T06:00:00Z' });
		delete prev.marketplaces[0].policy.listingPolicyViolations;
		const f = detectFindings(base({ performance: perf({ listing: 2, ahr: 260 }), previousPerformance: prev })).findings.find((x) => x.issueType.startsWith('VIOLATION_'))!;
		expect(f).toMatchObject({ issueType: 'VIOLATION_HIGH_IMPACT', confidence: 'high' });
		expect(f.evidence.before).toBe(0);
	});
});

// ─── Findings merge ───────────────────────────────────────────────────────

describe('findings', () => {
	const auto = parseMonitorConfig({}).autoCaseTypes;
	const detected = detectFindings(base({ financeEvents: { guaranteeClaims: [{ orderId: '1', postedDate: 'd', amount: 1, currency: 'USD', marketplace: null }, { orderId: '2', postedDate: 'd', amount: 1, currency: 'USD', marketplace: null }], chargebacks: [] } })).findings[0];
	const stored = (over: Partial<StoredFinding> = {}): StoredFinding => ({
		id: 'f1', status: 'case_created', severity: 'medium', confidence: 'high', sfdcCaseId: '500x',
		evidence: { items: [{ key: detected.items[0].key, orderId: '1' }] }, ...over
	});
	it('only explicit signals on auto-case types qualify', () => {
		expect(qualifiesForCase({ issueType: 'AZ_CLAIMS', confidence: 'high' }, auto)).toBe(true);
		expect(qualifiesForCase({ issueType: 'AZ_CLAIMS', confidence: 'low' }, auto)).toBe(false);
		expect(qualifiesForCase({ issueType: 'LISTING_OPTIMIZATION', confidence: 'high' }, auto)).toBe(false);
	});
	it('merging appends only unseen items and never lowers severity', () => {
		const m = mergeFinding(stored({ severity: 'critical' }), detected, auto);
		expect(m.newItems.map((i) => i.orderId)).toEqual(['2']);
		expect(m.severity).toBe('critical');
		expect(m.status).toBe('case_created');
		expect(m.evidence.itemsTotal).toBe(2);
	});
	it('a review finding escalates to open once it qualifies — unless it already has a case', () => {
		expect(mergeFinding(stored({ status: 'review', confidence: 'low', sfdcCaseId: null }), detected, auto)).toMatchObject({ status: 'open', escalated: true });
		expect(mergeFinding(stored({ status: 'review', confidence: 'low', sfdcCaseId: '500y' }), detected, auto)).toMatchObject({ status: 'review', escalated: false });
	});
});

// ─── Connection health ────────────────────────────────────────────────────

describe('connection health', () => {
	it('classifies probe errors', () => {
		expect(classifyProbeError(new Error('LWA refresh failed (400): {"error":"invalid_grant"}')).kind).toBe('auth_revoked');
		expect(classifyProbeError(new Error('LWA refresh failed (401): {"error":"invalid_client"}')).kind).toBe('config');
		expect(classifyProbeError(Object.assign(new Error('denied'), { status: 403 })).kind).toBe('access_denied');
		expect(classifyProbeError(Object.assign(new Error('slow down'), { status: 429 })).kind).toBe('transient');
		expect(classifyProbeError(new Error('fetch failed')).kind).toBe('transient');
		expect(classifyProbeError(new Error('???')).kind).toBe('transient');
	});
	it('revocation is lost at once; transient errors degrade first', () => {
		expect(nextSpapiHealth({ health: 'healthy', failureCount: 0 }, { kind: 'auth_revoked', code: 'invalid_grant', message: 'x' }, 2)).toMatchObject({ health: 'lost', event: 'lost' });
		const t1 = nextSpapiHealth({ health: 'healthy', failureCount: 0 }, { kind: 'transient', code: 'http_503', message: 'x' }, 2);
		expect(t1).toMatchObject({ health: 'degraded', event: 'degraded', failureCount: 1 });
		expect(nextSpapiHealth({ health: t1.health, failureCount: t1.failureCount }, { kind: 'transient', code: 'http_503', message: 'x' }, 2)).toMatchObject({ health: 'lost', event: 'lost' });
		expect(nextSpapiHealth({ health: 'lost', failureCount: 3 }, { kind: 'ok' }, 2)).toMatchObject({ health: 'healthy', event: 'restored', failureCount: 0 });
		expect(nextSpapiHealth({ health: 'unknown', failureCount: 0 }, { kind: 'ok' }, 2).event).toBe('connected');
		expect(nextSpapiHealth({ health: 'healthy', failureCount: 0 }, { kind: 'ok' }, 2).event).toBeNull();
	});
	it('SPN health and events', () => {
		expect(spnHealthFrom(['active', 'active'], true)).toBe('active');
		expect(spnHealthFrom(['active', 'missing'], true)).toBe('partial');
		expect(spnHealthFrom(['missing'], true)).toBe('missing');
		expect(spnHealthFrom([], false)).toBe('disabled');
		expect(spnEvent('active', 'partial')).toBe('subscription_missing');
		expect(spnEvent('partial', 'missing')).toBeNull();
		expect(spnEvent('missing', 'active')).toBe('subscription_restored');
	});
	it('renewal reminder fires inside the window at most weekly', () => {
		const connectedAt = new Date('2025-12-10T00:00:00Z');
		expect(authorizationRenewal({ connectedAt, ttlDays: 365, warnDays: 30, now: NOW, lastWarnedAt: null }).warn).toBe(true);
		expect(authorizationRenewal({ connectedAt, ttlDays: 365, warnDays: 30, now: NOW, lastWarnedAt: new Date('2026-11-18T00:00:00Z') }).warn).toBe(false);
		expect(authorizationRenewal({ connectedAt: new Date('2026-06-01T00:00:00Z'), ttlDays: 365, warnDays: 30, now: NOW, lastWarnedAt: null }).warn).toBe(false);
		expect(authorizationRenewal({ connectedAt, ttlDays: 0, warnDays: 30, now: NOW, lastWarnedAt: null })).toEqual({ dueAt: null, warn: false });
	});
});

// ─── Case builder ─────────────────────────────────────────────────────────

describe('case builder', () => {
	const f = detectFindings(base({ spnAccountStatus: { current: 'AT_RISK', previous: 'NORMAL', eventTime: '2026-11-20T10:00:00Z' }, performance: perf() })).findings.find((x) => x.issueType === 'ACCOUNT_AT_RISK')!;
	const ctx: CaseContext = {
		finding: { id: '11111111-2222-3333-4444-555555555555', issueType: f.issueType, severity: f.severity, confidence: f.confidence, title: f.title, firstSeenAt: '2026-11-20T10:05:00Z', lastSeenAt: '2026-11-20T11:05:00Z', evidence: { ...f.evidence, summary: f.summary, expediteBy: f.expediteBy, items: [] }, sources: f.sources },
		store: { id: 's1', name: 'Bright Home', sellerId: 'A1SELLER', marketplaces: 'US', sfdcStoreId: 'a0X1', sfdcAccountId: '0011', sfdcContactId: null },
		health: { spapiHealth: 'healthy', spapiCheckedAt: '2026-11-20T03:00:00Z', spnHealth: 'active', accountStatus: 'AT_RISK', ahrScore: 320 },
		performance: perf(),
		otherFindings: [{ issueType: 'ODR', title: 'US ODR 1.50% (MFN)', status: 'case_created', sfdcCaseId: '500z' }],
		recordTypeId: null,
		caseOrigin: null
	};
	it('builds a linked, prioritised case with the expedite deadline and JSON evidence', () => {
		const p = buildCasePayload(ctx);
		expect(String(p.Subject)).toMatch(/^Account at Risk of Deactivation: /);
		expect((p.Subject as string).length).toBeLessThanOrEqual(255);
		expect(p).toMatchObject({ Status: 'New', Priority: 'High', AccountId: '0011', [SF_CASE_FIELDS.store]: 'a0X1', [SF_CASE_FIELDS.expediteBy]: '2026-11-22T10:00:00.000Z' });
		expect(p).not.toHaveProperty('ContactId');
		expect(p).not.toHaveProperty('Origin');
		expect(JSON.parse(p[SF_CASE_FIELDS.evidence] as string).finding.id).toBe(ctx.finding.id);
	});
	it('description gathers the 360° context', () => {
		const d = buildCaseDescription(ctx);
		for (const s of ['EXPEDITE', 'Bright Home', 'Account Health report', 'ODR MFN', 'Other active issues', 'Monitor finding id: 11111111']) expect(d).toContain(s);
		expect(issueType('ACCOUNT_AT_RISK').label).toBe('Account at Risk of Deactivation');
	});
});

// ─── Job batching ─────────────────────────────────────────────────────────

describe('batch cursor', () => {
	const s = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${i}` }));
	it('done only when a short page was fully processed', () => {
		expect(batchResult(s(3), 3, 25, null)).toEqual({ done: true, nextCursor: null });
		expect(batchResult(s(25), 25, 25, null)).toEqual({ done: false, nextCursor: 'id-24' });
		expect(batchResult(s(10), 4, 25, 'c')).toEqual({ done: false, nextCursor: 'id-3' });
		expect(batchResult([], 0, 25, 'c')).toEqual({ done: true, nextCursor: null });
	});
});

// ─── Focus marketplace ────────────────────────────────────────────────────

describe('focus marketplace', () => {
	it('defaults to the US only', () => {
		expect(parseMonitorConfig({}).focusMarketplaces).toEqual(['US']);
	});
	it('can be widened with SPAPI_MONITOR_MARKETPLACES (upper-cased, de-duplicated)', () => {
		expect(parseMonitorConfig({ SPAPI_MONITOR_MARKETPLACES: 'us, ca,US' }).focusMarketplaces).toEqual(['US', 'CA']);
	});
	it('an empty value falls back to the US', () => {
		expect(parseMonitorConfig({ SPAPI_MONITOR_MARKETPLACES: ' , ' }).focusMarketplaces).toEqual(['US']);
	});
});

// ─── Why an issue was found ───────────────────────────────────────────────

describe('every finding says why it was raised', () => {
	it('detectors always return a rule, a sentence and an observed value', () => {
		const prev = perf({ capturedAt: '2026-11-19T06:00:00Z' });
		prev.marketplaces[0].odr[1].claims = 0;
		const issue = { code: '18027', message: 'Suppressed', severity: 'ERROR' as const, categories: [], enforcementActions: ['LISTING_SUPPRESSED'], exemption: null };
		const inputs: DetectionInput[] = [
			base({ spnAccountStatus: { current: 'AT_RISK', previous: 'NORMAL', eventTime: '2026-11-20T10:00:00Z' } }),
			base({ spnAccountStatus: { current: 'DEACTIVATED', previous: 'AT_RISK', eventTime: '2026-11-20T10:00:00Z' } }),
			base({ performance: perf({ ahr: 150 }) }),
			base({ performance: perf(), previousPerformance: prev }),
			base({ performance: perf({ listing: 5 }), previousPerformance: perf({ capturedAt: '2026-11-19T06:00:00Z', listing: 1 }) }),
			base({ financeEvents: { guaranteeClaims: [{ orderId: '1', postedDate: '2026-11-19', amount: -5, currency: 'USD', marketplace: 'Amazon.com' }], chargebacks: [] } }),
			base({ listingIssues: [{ marketplaceId: US, sku: 'A', asin: 'B0A', productName: 'a', issues: [issue] }] }),
			base({ participations: [{ marketplaceId: US, isParticipating: true, hasSuspendedListings: true }] })
		];
		const findings = inputs.flatMap((i) => detectFindings(i).findings);
		expect(findings.length).toBeGreaterThanOrEqual(8);
		for (const f of findings) {
			expect(f.reason.rule, f.title).toMatch(/^[a-z0-9_]+$/);
			expect(f.reason.detail.length, f.title).toBeGreaterThan(20);
			expect(f.reason.observed, f.title).not.toBeUndefined();
		}
	});
	it('the reason is stored with the finding evidence', async () => {
		const { buildEvidence } = await import('$lib/server/amazon_monitor/findings');
		const f = detectFindings(base({ spnAccountStatus: { current: 'AT_RISK', previous: 'NORMAL', eventTime: '2026-11-20T10:00:00Z' } })).findings[0];
		expect(buildEvidence(f, f.items).reason).toEqual(f.reason);
	});
});

describe('issue history diff', () => {
	const same = { severity: 'high' as const, status: 'review' as const, summary: 'a' };
	const merged = { severity: 'high' as const, status: 'review' as const, summary: 'a', newItemCount: 0, escalated: false };
	it('writes nothing when an hourly re-sighting changed nothing', () => {
		expect(diffIssue(same, merged)).toEqual([]);
	});
	it('records a severity change', () => {
		expect(diffIssue(same, { ...merged, severity: 'critical' }).map((e) => e.type)).toEqual(['severity_changed']);
	});
	it('records escalation to an open issue', () => {
		expect(diffIssue(same, { ...merged, status: 'open', escalated: true }).map((e) => e.type)).toEqual(['escalated']);
	});
	it('records new evidence', () => {
		expect(diffIssue(same, { ...merged, newItemCount: 2 })[0]).toMatchObject({ type: 'evidence_added', after: { newItems: 2 } });
	});
	it('a summary-only change is one "updated" event; a more specific event takes its place', () => {
		expect(diffIssue(same, { ...merged, summary: 'b' }).map((e) => e.type)).toEqual(['updated']);
		expect(diffIssue(same, { ...merged, summary: 'b', severity: 'critical' }).map((e) => e.type)).toEqual(['severity_changed']);
	});
});

describe('history migration', () => {
	const sqlText = readFileSync(join(process.cwd(), 'db/migrations/054_spapi_issue_events.sql'), 'utf8');
	it('only adds a new table and indexes (no change to existing customer tables)', () => {
		expect(sqlText).toMatch(/CREATE TABLE IF NOT EXISTS spapi_issue_events/);
		expect(sqlText).not.toMatch(/ALTER TABLE|DROP |DELETE FROM|UPDATE /i);
	});
});

// ─── Admin sync: Case description block and switches ──────────────────────

import { ADMIN_SYNC_CASE_ORIGIN, MONITOR_BLOCK_END, MONITOR_BLOCK_START, buildMonitorBlock, contentHash, mergeMonitorBlock } from '$lib/server/amazon_monitor/case-builder';
import { adminSyncBlockedReason, canAdminSyncCases, canUpdateSyncedCases } from '$lib/server/amazon_monitor/config';

const LIVE_ENV = { SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CUSTOMER_FACING: 'true', SPAPI_MONITOR_CREATE_CASES: 'true' };
function syncCtx(over: Partial<CaseContext> = {}): CaseContext {
	return {
		finding: { id: 'f1', issueType: 'ODR', severity: 'high', confidence: 'high', title: 'US ODR 1.50%', firstSeenAt: '2026-11-20T00:00:00Z', lastSeenAt: '2026-11-20T01:00:00Z', evidence: { summary: 'ODR 1.50%', items: [] }, sources: ['REPORT_SELLER_PERFORMANCE'] },
		store: { id: 's1', name: 'Store', sellerId: 'A1', marketplaces: 'US', sfdcStoreId: 'a0X', sfdcAccountId: '001', sfdcContactId: null },
		health: { spapiHealth: 'healthy', spapiCheckedAt: '2026-11-20T01:00:00Z', spnHealth: 'active', accountStatus: 'NORMAL', ahrScore: 300 },
		performance: null, otherFindings: [], recordTypeId: null, caseOrigin: ADMIN_SYNC_CASE_ORIGIN, openedBy: 'an Appeals Doctor admin', ...over
	};
}

describe('admin sync switches', () => {
	it('is blocked by default, with the reason in plain words', () => {
		const c = parseMonitorConfig({});
		expect(canAdminSyncCases(c)).toBe(false);
		expect(adminSyncBlockedReason(c)).toMatch(/Monitoring is off/);
		expect(adminSyncBlockedReason(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true' }))).toMatch(/Dry run/);
		expect(adminSyncBlockedReason(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false' }))).toMatch(/Customer-facing/);
		expect(adminSyncBlockedReason(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CUSTOMER_FACING: 'true' }))).toMatch(/Case creation/);
	});
	it('needs every switch; the scan does not open Cases by itself unless asked', () => {
		const c = parseMonitorConfig(LIVE_ENV);
		expect(canAdminSyncCases(c)).toBe(true);
		expect(adminSyncBlockedReason(c)).toBeNull();
		expect(c.autoCreateCases).toBe(false);
		expect(parseMonitorConfig({ ...LIVE_ENV, SPAPI_MONITOR_AUTO_CREATE_CASES: 'true' }).autoCreateCases).toBe(true);
	});
	it('updating synced Cases is on by default but still needs dry run off and customer-facing on', () => {
		expect(parseMonitorConfig({}).syncCaseUpdates).toBe(true);
		expect(canUpdateSyncedCases(parseMonitorConfig({}))).toBe(false);
		expect(canUpdateSyncedCases(parseMonitorConfig(LIVE_ENV))).toBe(true);
		expect(canUpdateSyncedCases(parseMonitorConfig({ ...LIVE_ENV, SPAPI_MONITOR_SYNC_CASE_UPDATES: 'false' }))).toBe(false);
	});
	it('every Case from the admin sync uses the agreed Origin', () => {
		expect(ADMIN_SYNC_CASE_ORIGIN).toBe('WebApp-Api-Salesforce');
		expect(buildCasePayload(syncCtx())).toMatchObject({ Origin: 'WebApp-Api-Salesforce' });
	});
});

describe('Case description: monitor block', () => {
	const block = buildMonitorBlock(syncCtx());
	it('is wrapped in markers and says an admin sent it', () => {
		expect(block.startsWith(MONITOR_BLOCK_START)).toBe(true);
		expect(block.endsWith(MONITOR_BLOCK_END)).toBe(true);
		expect(block).toContain('Sent to Salesforce by an Appeals Doctor admin');
	});
	it('replaces the old block and keeps what people wrote above and below it', () => {
		const current = `Notes first.\n\n${MONITOR_BLOCK_START}\nold\n${MONITOR_BLOCK_END}\nNotes after.`;
		const merged = mergeMonitorBlock(current, block);
		expect(merged.startsWith('Notes first.')).toBe(true);
		expect(merged.endsWith('Notes after.')).toBe(true);
		expect(merged).not.toContain('\nold\n');
		expect(merged.match(new RegExp(MONITOR_BLOCK_START.replace(/[()]/g, '\\$&'), 'g'))).toHaveLength(1);
	});
	it('appends below a person\'s text when the markers were removed, and fills an empty description', () => {
		expect(mergeMonitorBlock('Only my notes', block)).toBe(`Only my notes\n\n${block}`);
		expect(mergeMonitorBlock(null, block)).toBe(block);
	});
	it('never exceeds the Salesforce limit and never cuts a person\'s text', () => {
		const huge = `${'x'.repeat(40_000)}`;
		const merged = mergeMonitorBlock(`${MONITOR_BLOCK_START}\nold\n${MONITOR_BLOCK_END}`, `${MONITOR_BLOCK_START}\n${huge}\n${MONITOR_BLOCK_END}`, 32_000);
		expect(merged.length).toBeLessThanOrEqual(32_000);
		expect(merged.endsWith(MONITOR_BLOCK_END)).toBe(true);
		const mine = 'n'.repeat(31_900);
		expect(mergeMonitorBlock(mine, block, 32_000)).toBe(mine);
	});
	it('the fingerprint ignores "last seen" and connection-check times but changes with real content', () => {
		const base = contentHash(syncCtx());
		expect(contentHash(syncCtx({ finding: { ...syncCtx().finding, lastSeenAt: '2026-12-01T00:00:00Z' }, health: { ...syncCtx().health!, spapiCheckedAt: '2026-12-01T00:00:00Z' } }))).toBe(base);
		expect(contentHash(syncCtx({ finding: { ...syncCtx().finding, severity: 'critical' } }))).not.toBe(base);
		expect(contentHash(syncCtx({ resolvedAt: '2026-11-25T00:00:00Z' }))).not.toBe(base);
	});
	it('shows the reason, the references and the history when given', () => {
		const text = buildMonitorBlock(syncCtx({
			reason: { rule: 'odr_above_target', detail: 'ODR is above target.', observed: 0.015, threshold: 0.01 },
			reference: { mainLink: { label: 'SC', url: 'https://sellercentral.amazon.com/' }, directLinks: [], steps: ['Open Account Health'], notes: ['Check the window'], verified: false },
			history: [{ at: '2026-11-20T00:00:00Z', label: 'Detected', detail: 'first' }],
			resolvedAt: '2026-11-25T00:00:00Z'
		}));
		for (const part of ['Why it was found:', 'ODR is above target.', 'Where to look in Amazon:', '1. Open Account Health', 'Recent history:', 'AMAZON NO LONGER REPORTS THIS']) expect(text).toContain(part);
	});
});
