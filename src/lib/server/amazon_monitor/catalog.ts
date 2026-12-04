/**
 * Single source of truth for "what can Amazon's APIs tell us about each case
 * type we sell". The detectors, the case builder, the config (auto-case
 * policy) and docs/spapi-investigation.md all key off this file.
 *
 * coverage
 *   auto     — a specific, machine-readable Amazon signal exists; the scan can
 *              open a Case on its own (subject to the safety switches).
 *   signal   — only an indirect signal exists (e.g. a count went up, a score
 *              dropped). Recorded as a finding; opens a Case only if the type
 *              is in the auto-case set.
 *   context  — not detectable from the API, but API data enriches a Case a
 *              person opened (pre-filled evidence).
 *   none     — no Amazon API data; fully manual.
 *
 * kind
 *   condition — a state with a start and an end (at risk, ODR above target,
 *               listing suppressed). One active finding per episode; it is
 *               resolved when the signal clears.
 *   event     — something that happened (a claim, a chargeback, a new
 *               violation). New items are appended to the active finding.
 *   none      — not detected.
 *
 * phase — when the data source is wired: 1 = in this branch, 2 = next
 * (same app/roles, more endpoints), 3 = needs a new connection or approval.
 */

export type Coverage = 'auto' | 'signal' | 'context' | 'none';
export type IssueKind = 'condition' | 'event' | 'none';
export type Severity = 'critical' | 'high' | 'medium' | 'low';

export const SEVERITY_RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3, critical: 4 };

// ─── Data sources ─────────────────────────────────────────────────────────

export type SourceKey =
	| 'SPN_ACCOUNT_STATUS_CHANGED'
	| 'SPN_LISTINGS_ITEM_ISSUES_CHANGE'
	| 'SPN_LISTINGS_ITEM_STATUS_CHANGE'
	| 'SPN_BRANDED_ITEM_CONTENT_CHANGE'
	| 'SPN_ANY_OFFER_CHANGED'
	| 'REPORT_SELLER_PERFORMANCE'
	| 'REPORT_SELLER_FEEDBACK'
	| 'REPORT_SUPPRESSED_LISTINGS'
	| 'REPORT_FBA_INVENTORY'
	| 'REPORT_SALES_AND_TRAFFIC'
	| 'LISTINGS_ITEMS'
	| 'LISTINGS_RESTRICTIONS'
	| 'CATALOG_ITEMS'
	| 'SELLERS_PARTICIPATIONS'
	| 'SELLERS_ACCOUNT'
	| 'FINANCES'
	| 'FBA_INVENTORY'
	| 'ORDERS'
	| 'APLUS_CONTENT'
	| 'ADS_API'
	| 'EXTERNAL'
	| 'APP_DATA';

export interface SourceDef {
	key: SourceKey;
	label: string;
	/** API operation / report type. */
	operation: string;
	mechanism: 'push' | 'pull' | 'report' | 'internal';
	/** SP-API role the app must hold (Developer Central → app → roles). */
	role: string | null;
	phase: 1 | 2 | 3;
}

export const SOURCES: Record<SourceKey, SourceDef> = {
	SPN_ACCOUNT_STATUS_CHANGED: {
		key: 'SPN_ACCOUNT_STATUS_CHANGED', label: 'SPN · Account status changed',
		operation: 'Notifications API — ACCOUNT_STATUS_CHANGED (previous/current: NORMAL / AT_RISK / DEACTIVATED; whole account, no marketplace). SQS, payload 2021-01-01',
		mechanism: 'push', role: 'Selling Partner Insights', phase: 1
	},
	SPN_LISTINGS_ITEM_ISSUES_CHANGE: {
		key: 'SPN_LISTINGS_ITEM_ISSUES_CHANGE', label: 'SPN · Listing issues changed',
		operation: 'Notifications API — LISTINGS_ITEM_ISSUES_CHANGE (severity + enforcement actions per SKU). EventBridge only, payload 2023-12-13',
		mechanism: 'push', role: 'Product Listing', phase: 1
	},
	SPN_LISTINGS_ITEM_STATUS_CHANGE: {
		key: 'SPN_LISTINGS_ITEM_STATUS_CHANGE', label: 'SPN · Listing status changed',
		operation: 'Notifications API — LISTINGS_ITEM_STATUS_CHANGE (buyable / discoverable / deleted). EventBridge only',
		mechanism: 'push', role: 'Product Listing', phase: 1
	},
	SPN_BRANDED_ITEM_CONTENT_CHANGE: {
		key: 'SPN_BRANDED_ITEM_CONTENT_CHANGE', label: 'SPN · Branded item content changed',
		operation: 'Notifications API — BRANDED_ITEM_CONTENT_CHANGE (content changed on a brand-owned ASIN). EventBridge only',
		mechanism: 'push', role: 'Product Listing', phase: 2
	},
	SPN_ANY_OFFER_CHANGED: {
		key: 'SPN_ANY_OFFER_CHANGED', label: 'SPN · Offers changed',
		operation: 'Notifications API — ANY_OFFER_CHANGED (new sellers / Buy Box changes on an ASIN) — not yet verified',
		mechanism: 'push', role: 'Pricing', phase: 3
	},
	REPORT_SELLER_PERFORMANCE: {
		key: 'REPORT_SELLER_PERFORMANCE', label: 'Account Health report',
		operation: 'Reports API — GET_V2_SELLER_PERFORMANCE_REPORT (account status per marketplace, AHR, ODR/LSR/PFCR/VTR/OTDR/IDR with GOOD|BAD status + target, policy violation counts). Request-only',
		mechanism: 'report', role: 'Selling Partner Insights', phase: 1
	},
	REPORT_SELLER_FEEDBACK: {
		key: 'REPORT_SELLER_FEEDBACK', label: 'Seller feedback report',
		operation: 'Reports API — GET_SELLER_FEEDBACK_DATA (1–3★ feedback only: date, rating, comment, response, order id). TSV, request-only',
		mechanism: 'report', role: 'Selling Partner Insights or Amazon Fulfillment', phase: 2
	},
	REPORT_SUPPRESSED_LISTINGS: {
		key: 'REPORT_SUPPRESSED_LISTINGS', label: 'Suppressed listings report',
		operation: 'Reports API — GET_MERCHANTS_LISTINGS_FYP_REPORT (suppressed listings + reason)',
		mechanism: 'report', role: 'Product Listing', phase: 2
	},
	REPORT_FBA_INVENTORY: {
		key: 'REPORT_FBA_INVENTORY', label: 'FBA inventory planning report',
		operation: 'Reports API — GET_FBA_OVERAGE_FEE_CHARGES_DATA (storage_limit_volume / storage_usage_volume) + GET_FBA_INVENTORY_PLANNING_DATA (age, excess units)',
		mechanism: 'report', role: 'Amazon Fulfillment', phase: 2
	},
	REPORT_SALES_AND_TRAFFIC: {
		key: 'REPORT_SALES_AND_TRAFFIC', label: 'Sales & Traffic report',
		operation: 'Reports API — GET_SALES_AND_TRAFFIC_REPORT (already used for revenue-at-risk)',
		mechanism: 'report', role: 'Brand Analytics', phase: 1
	},
	LISTINGS_ITEMS: {
		key: 'LISTINGS_ITEMS', label: 'Listings Items API',
		operation: 'Listings Items 2021-08-01 — searchListingsItems (withIssueSeverity, withStatus/withoutStatus, includedData=issues,summaries) / getListingsItem',
		mechanism: 'pull', role: 'Product Listing (or Inventory and Order Tracking)', phase: 1
	},
	LISTINGS_RESTRICTIONS: {
		key: 'LISTINGS_RESTRICTIONS', label: 'Listings Restrictions API',
		operation: 'Listings Restrictions 2021-08-01 — getListingsRestrictions (APPROVAL_REQUIRED / NOT_ELIGIBLE per ASIN)',
		mechanism: 'pull', role: 'Product Listing', phase: 2
	},
	CATALOG_ITEMS: {
		key: 'CATALOG_ITEMS', label: 'Catalog Items API',
		operation: 'Catalog Items 2022-04-01 — getCatalogItem / searchCatalogItems (brand, attributes, images, ranks)',
		mechanism: 'pull', role: 'Product Listing', phase: 2
	},
	SELLERS_PARTICIPATIONS: {
		key: 'SELLERS_PARTICIPATIONS', label: 'Sellers · marketplace participations',
		operation: 'Sellers v1 — getMarketplaceParticipations (isParticipating, hasSuspendedListings) — already used',
		mechanism: 'pull', role: 'Product Listing or Selling Partner Insights', phase: 1
	},
	SELLERS_ACCOUNT: {
		key: 'SELLERS_ACCOUNT', label: 'Sellers · account',
		operation: 'Sellers v1 — getAccount (businessType, sellingPlan, business{name, address, registration no.}, primaryContact, storeName)',
		mechanism: 'pull', role: 'Account Information Service Provider or Finance and Accounting', phase: 2
	},
	FINANCES: {
		key: 'FINANCES', label: 'Finances API',
		operation: 'Finances v0 — listFinancialEvents (GuaranteeClaimEventList = A-to-z, ChargebackEventList, AdjustmentEventList…); 2024-06-19 listTransactions is the newer equivalent',
		mechanism: 'pull', role: 'Finance and Accounting', phase: 1
	},
	FBA_INVENTORY: {
		key: 'FBA_INVENTORY', label: 'FBA Inventory API',
		operation: 'FBA Inventory v1 — getInventorySummaries (fulfillable / inbound / unfulfillable / researching)',
		mechanism: 'pull', role: 'Amazon Fulfillment', phase: 2
	},
	ORDERS: {
		key: 'ORDERS', label: 'Orders API (no PII)',
		operation: 'Orders v0 — getOrders / getOrder (status, fulfillment channel, ship-by dates; buyer PII NOT requested)',
		mechanism: 'pull', role: 'Inventory and Order Tracking', phase: 2
	},
	APLUS_CONTENT: {
		key: 'APLUS_CONTENT', label: 'A+ Content API',
		operation: 'A+ Content 2020-11-01 — searchContentDocuments / getContentDocument (APPROVED | DRAFT | REJECTED | SUBMITTED; poll ≤ 1/h per document)',
		mechanism: 'pull', role: 'Product Listing or Brand Analytics', phase: 2
	},
	ADS_API: {
		key: 'ADS_API', label: 'Amazon Ads API (separate connection)',
		operation: 'Amazon Ads API — profiles, Sponsored Products servingStatus (ADVERTISER_POLICING_SUSPENDED, AD_POLICING_SUSPENDED, ADVERTISER_PAYMENT_FAILURE…). Own LWA consent (advertising::campaign_management)',
		mechanism: 'pull', role: null, phase: 3
	},
	EXTERNAL: {
		key: 'EXTERNAL', label: 'External (non-Amazon)',
		operation: 'e.g. USPTO trademark status APIs',
		mechanism: 'pull', role: null, phase: 3
	},
	APP_DATA: {
		key: 'APP_DATA', label: 'Our data',
		operation: 'Postgres + Salesforce: store, account, contracts, open cases, finding history, connection health',
		mechanism: 'internal', role: null, phase: 1
	}
};

// ─── Case types ───────────────────────────────────────────────────────────

export type IssueTypeKey =
	| 'AZ_CLAIMS'
	| 'ACCOUNT_AT_RISK'
	| 'ACCOUNT_OWNERSHIP_TRANSFER'
	| 'AD_SUSPENSION'
	| 'ARBITRATION'
	| 'BLOCKED_LISTING'
	| 'BRAND_APPROVAL'
	| 'BRAND_REINSTATEMENT_UNGATING'
	| 'CHARGEBACK'
	| 'EXPEDITED_APPEAL_48H'
	| 'FBA_ACCOUNT_SUSPENSION'
	| 'FBA_FEEDBACK_REMOVAL'
	| 'FBM_ACCOUNT_SUSPENSION'
	| 'FBM_FEEDBACK_REMOVAL'
	| 'VIOLATION_HIGH_CRITICAL'
	| 'VIOLATION_HIGH_IMPACT'
	| 'VIOLATION_HIGH_REPEAT'
	| 'VIOLATION_MEDIUM_REPEAT'
	| 'VIOLATION_MEDIUM_IMPACT'
	| 'VIOLATION_LOW_REPEAT'
	| 'VIOLATION_LOW_IMPACT'
	| 'VIOLATION_NO_IMPACT'
	| 'ODR'
	| 'LSR'
	| 'PFCR'
	| 'VTR'
	| 'SELLER_ACCOUNT_CREATION'
	| 'FBA_STORAGE_INCREASE'
	| 'SUSPENDED_ACCOUNT'
	| 'TRADEMARK_APPLICATION'
	| 'VENDOR_CENTRAL_REVIEW'
	| 'BRAND_PROTECTION'
	| 'LISTING_CREATION'
	| 'LISTING_OPTIMIZATION'
	| 'PRIVATE_LABEL_LAUNCH'
	| 'APLUS_CONTENT'
	| 'VIDEO_CONTENT';

export interface IssueTypeDef {
	key: IssueTypeKey;
	/** Exactly as the service is named in Salesforce (Product2.Name). */
	label: string;
	group: 'account' | 'violation' | 'performance' | 'listing' | 'brand' | 'finance' | 'feedback' | 'fba' | 'growth';
	coverage: Coverage;
	kind: IssueKind;
	/** Default auto-case policy (overridable with SPAPI_MONITOR_AUTO_CASE_TYPES). */
	autoCase: boolean;
	defaultSeverity: Severity;
	sources: SourceKey[];
	/** How we detect it. */
	detect: string;
	/** What is collected onto the Case. */
	evidence: string[];
	/** What the API cannot tell us. */
	gaps?: string;
}

const VIOLATION_EVIDENCE = [
	'Policy category, marketplace, defect count before → after',
	'Account Health Rating before → after and its status',
	'Account status per marketplace',
	'Prior violations in the same category (repeat history)',
	'Listing issues / enforcement actions on affected SKUs'
];

const VIOLATION_GAP =
	'Verified: the API exposes per-category defect counts with a GOOD/BAD/NONE status — no per-violation impact level. The tier is DERIVED (AHR drop + category) and must be calibrated on real accounts before auto-casing medium/low tiers.';

export const ISSUE_TYPES: readonly IssueTypeDef[] = [
	{
		key: 'AZ_CLAIMS', label: 'A-Z Claims', group: 'finance', coverage: 'auto', kind: 'event', autoCase: true, defaultSeverity: 'high',
		sources: ['FINANCES', 'REPORT_SELLER_PERFORMANCE', 'ORDERS'],
		detect: 'New GuaranteeClaimEventList entries in Finances (claim charged to the seller), plus the A-to-z claims count inside ODR from the Account Health report.',
		evidence: ['Amazon order id, claim amount + currency, posted date per claim', 'A-to-z claims in the current ODR window', 'Order fulfillment channel and dates (Orders API, no buyer PII)'],
		gaps: 'Claims appear in Finances when they are charged, not when the buyer files them; open (undecided) claims are only visible as a count in the report.'
	},
	{
		key: 'ACCOUNT_AT_RISK', label: 'Account at Risk of Deactivation', group: 'account', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'critical',
		sources: ['SPN_ACCOUNT_STATUS_CHANGED', 'REPORT_SELLER_PERFORMANCE'],
		detect: 'ACCOUNT_STATUS_CHANGED → AT_RISK (near real time; whole account), or accountStatuses AT_RISK for a marketplace / AHR in the at-risk band in the daily Account Health report.',
		evidence: ['Status per marketplace and when it changed', 'AHR score + status', 'All performance metrics and policy violation counts', 'Open listing issues with enforcement actions', 'Recent findings for the store']
	},
	{
		key: 'ACCOUNT_OWNERSHIP_TRANSFER', label: 'Account Ownership Transfer', group: 'account', coverage: 'context', kind: 'none', autoCase: false, defaultSeverity: 'medium',
		sources: ['SELLERS_ACCOUNT', 'SELLERS_PARTICIPATIONS', 'APP_DATA'],
		detect: 'Not detectable — a business request.',
		evidence: ['Current legal entity, business type, selling plan, primary contact (getAccount)', 'Marketplaces the account sells in', 'Account health at time of request'],
		gaps: 'Transfers are handled by Seller Support; no API.'
	},
	{
		key: 'AD_SUSPENSION', label: 'Ad Suspension', group: 'account', coverage: 'signal', kind: 'condition', autoCase: false, defaultSeverity: 'high',
		sources: ['ADS_API'],
		detect: 'Only through the Amazon Ads API (separate seller consent): servingStatus ADVERTISER_POLICING_SUSPENDED / AD_POLICING_SUSPENDED / ADVERTISER_PAYMENT_FAILURE on campaigns and ads.',
		evidence: ['Ads profile, suspended campaigns/ads and serving status', 'Ad spend trend before suspension'],
		gaps: 'SP-API has no advertising data. Requires a second connection (Ads API LWA consent) per seller.'
	},
	{
		key: 'ARBITRATION', label: 'Arbitration', group: 'finance', coverage: 'context', kind: 'none', autoCase: false, defaultSeverity: 'high',
		sources: ['FINANCES', 'REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'Not detectable — legal process.',
		evidence: ['Withheld funds / debt recovery / reserve events from Finances', 'Account status history and prior cases'],
		gaps: 'No API for arbitration filings or reserve decisions.'
	},
	{
		key: 'BLOCKED_LISTING', label: 'Blocked Listing - Reinstate Product Listing', group: 'listing', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'high',
		sources: ['SPN_LISTINGS_ITEM_ISSUES_CHANGE', 'SPN_LISTINGS_ITEM_STATUS_CHANGE', 'LISTINGS_ITEMS', 'SELLERS_PARTICIPATIONS', 'REPORT_SUPPRESSED_LISTINGS'],
		detect: 'Listing issues with an enforcement action (listing suppressed / catalog item removed / search suppressed) from searchListingsItems or LISTINGS_ITEM_ISSUES_CHANGE; hasSuspendedListings=true from participations as a fallback signal.',
		evidence: ['Per SKU: ASIN, issue code, message, severity, enforcement actions, attribute names', 'Listing status (buyable / discoverable)', 'Revenue at risk per ASIN (Sales & Traffic report)']
	},
	{
		key: 'BRAND_APPROVAL', label: 'Brand Approval (For a Brand)', group: 'brand', coverage: 'context', kind: 'none', autoCase: false, defaultSeverity: 'medium',
		sources: ['LISTINGS_RESTRICTIONS', 'CATALOG_ITEMS'],
		detect: 'On demand: getListingsRestrictions for the brand\'s ASINs returns APPROVAL_REQUIRED with the approval link.',
		evidence: ['Restriction reason + approval link per ASIN/condition', 'Brand and category of the ASINs'],
		gaps: 'Only answers "may this seller list this ASIN"; Amazon does not push gating changes.'
	},
	{
		key: 'BRAND_REINSTATEMENT_UNGATING', label: 'Brand Reinstatement / Ungating', group: 'brand', coverage: 'signal', kind: 'condition', autoCase: false, defaultSeverity: 'medium',
		sources: ['LISTINGS_ITEMS', 'LISTINGS_RESTRICTIONS', 'SPN_LISTINGS_ITEM_ISSUES_CHANGE'],
		detect: 'Listing issues on existing SKUs that mention brand/approval restrictions, confirmed with getListingsRestrictions (APPROVAL_REQUIRED / NOT_ELIGIBLE).',
		evidence: ['Affected SKUs/ASINs and brand', 'Restriction reasons and approval links', 'Issue codes/messages'],
		gaps: 'No dedicated "brand gated" flag; inferred from issue text + restrictions, so it is review-only by default.'
	},
	{
		key: 'CHARGEBACK', label: 'Chargeback', group: 'finance', coverage: 'auto', kind: 'event', autoCase: true, defaultSeverity: 'high',
		sources: ['FINANCES', 'REPORT_SELLER_PERFORMANCE'],
		detect: 'New ChargebackEventList entries in Finances; chargeback count inside ODR from the Account Health report.',
		evidence: ['Order id, amount, posted date per chargeback', 'Chargebacks in the current ODR window']
	},
	{
		key: 'EXPEDITED_APPEAL_48H', label: 'Expedited appeal within 48 hours', group: 'account', coverage: 'context', kind: 'none', autoCase: false, defaultSeverity: 'critical',
		sources: ['SPN_ACCOUNT_STATUS_CHANGED', 'REPORT_SELLER_PERFORMANCE'],
		detect: 'Not a separate signal — every deactivation / at-risk case is flagged "expedite eligible" with the time Amazon reported the change, so the 48h clock is visible on the case.',
		evidence: ['Exact time of the status change (notification EventTime)', 'Deadline = change + 48h']
	},
	{
		key: 'FBA_ACCOUNT_SUSPENSION', label: 'FBA Account Suspension', group: 'account', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'critical',
		sources: ['SPN_ACCOUNT_STATUS_CHANGED', 'REPORT_SELLER_PERFORMANCE', 'FBA_INVENTORY'],
		detect: 'Account status DEACTIVATED and the seller fulfils through FBA (AFN orders in the ODR window; FBA inventory as a phase-2 check).',
		evidence: ['Status change time + marketplace', 'Full Account Health snapshot', 'FBA inventory at risk (units, value) — phase 2', 'Open violations and listing issues']
	},
	{
		key: 'FBA_FEEDBACK_REMOVAL', label: 'FBA Feedback Removal', group: 'feedback', coverage: 'auto', kind: 'event', autoCase: false, defaultSeverity: 'medium',
		sources: ['REPORT_SELLER_FEEDBACK', 'ORDERS', 'REPORT_SELLER_PERFORMANCE'],
		detect: 'New 1–2★ feedback in GET_SELLER_FEEDBACK_DATA (the report only carries 1–3★) on orders fulfilled by Amazon (AFN, from Orders API).',
		evidence: ['Feedback date, rating, comment, order id', 'Fulfillment channel', 'Negative feedback count inside ODR'],
		gaps: 'Phase 2 (report + Orders API). Whether Amazon will strike the feedback is a human judgement, so it is review-only by default.'
	},
	{
		key: 'FBM_ACCOUNT_SUSPENSION', label: 'FBM Account Suspension', group: 'account', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'critical',
		sources: ['SPN_ACCOUNT_STATUS_CHANGED', 'REPORT_SELLER_PERFORMANCE'],
		detect: 'Account status DEACTIVATED and the seller fulfils itself (only MFN orders in the ODR window).',
		evidence: ['Status change time + marketplace', 'LSR / PFCR / VTR / ODR — usual FBM suspension drivers', 'Open violations and listing issues']
	},
	{
		key: 'FBM_FEEDBACK_REMOVAL', label: 'FBM Feedback Removal', group: 'feedback', coverage: 'auto', kind: 'event', autoCase: false, defaultSeverity: 'medium',
		sources: ['REPORT_SELLER_FEEDBACK', 'ORDERS', 'REPORT_SELLER_PERFORMANCE'],
		detect: 'New 1–2★ feedback in GET_SELLER_FEEDBACK_DATA on merchant-fulfilled (MFN) orders.',
		evidence: ['Feedback date, rating, comment, order id', 'Fulfillment channel', 'Negative feedback count inside ODR'],
		gaps: 'Phase 2. Review-only by default (removal eligibility is a judgement call).'
	},
	{
		key: 'VIOLATION_HIGH_CRITICAL', label: 'High critical violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: true, defaultSeverity: 'critical',
		sources: ['REPORT_SELLER_PERFORMANCE', 'SPN_ACCOUNT_STATUS_CHANGED', 'APP_DATA'],
		detect: 'New violation (category count up) while the account is AT_RISK/DEACTIVATED or the AHR falls into the critical band / drops by the critical threshold.',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_HIGH_IMPACT', label: 'High impact violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: true, defaultSeverity: 'high',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'New violation with an AHR drop ≥ the high threshold, or in a high-impact category (IP, authenticity, safety, restricted products, review manipulation).',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_HIGH_REPEAT', label: 'High repeat violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: true, defaultSeverity: 'high',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'High-impact violation in a category that already had one inside the repeat window (our finding history).',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_MEDIUM_REPEAT', label: 'Medium repeat violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: false, defaultSeverity: 'medium',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'Medium-impact violation in a category that already had one inside the repeat window.',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_MEDIUM_IMPACT', label: 'Medium impact violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: false, defaultSeverity: 'medium',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'New violation with an AHR drop ≥ the medium threshold, or in a medium-impact category (listing policy, product condition).',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_LOW_REPEAT', label: 'Low repeat violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: false, defaultSeverity: 'low',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'Low-impact violation in a category that already had one inside the repeat window.',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_LOW_IMPACT', label: 'Low impact violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: false, defaultSeverity: 'low',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'New violation with a small AHR drop, or in a low-impact category.',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'VIOLATION_NO_IMPACT', label: 'No Impact Violation', group: 'violation', coverage: 'signal', kind: 'event', autoCase: false, defaultSeverity: 'low',
		sources: ['REPORT_SELLER_PERFORMANCE', 'APP_DATA'],
		detect: 'New violation (category count up) with no AHR change.',
		evidence: VIOLATION_EVIDENCE, gaps: VIOLATION_GAP
	},
	{
		key: 'ODR', label: 'ODR (Order Defect Rate)', group: 'performance', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'high',
		sources: ['REPORT_SELLER_PERFORMANCE', 'FINANCES', 'REPORT_SELLER_FEEDBACK'],
		detect: 'Order Defect Rate above Amazon\'s 1% target (AFN or MFN) in the Account Health report; "approaching" (≥ 0.8%) is recorded for review.',
		evidence: ['ODR per channel with order count and defect breakdown (negative feedback, A-to-z claims, chargebacks)', 'Underlying claims/chargebacks from Finances', 'Trend vs previous report']
	},
	{
		key: 'LSR', label: 'LSR (Late Shipment Rate)', group: 'performance', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'high',
		sources: ['REPORT_SELLER_PERFORMANCE', 'ORDERS'],
		detect: 'Late Shipment Rate above the 4% target (MFN only); "approaching" (≥ 3.2%) for review.',
		evidence: ['LSR with late/total shipments', 'Late orders (ship-by vs shipped date, Orders API phase 2)', 'Trend vs previous report']
	},
	{
		key: 'PFCR', label: 'PFCR (Pre-fulfilment Cancel Rate)', group: 'performance', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'high',
		sources: ['REPORT_SELLER_PERFORMANCE', 'ORDERS'],
		detect: 'Pre-fulfillment Cancel Rate above the 2.5% target (MFN only); "approaching" (≥ 2%) for review.',
		evidence: ['PFCR with cancelled/total orders', 'Seller-cancelled orders (Orders API phase 2)', 'Trend vs previous report']
	},
	{
		key: 'VTR', label: 'VTR (Valid Tracking Rate)', group: 'performance', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'high',
		sources: ['REPORT_SELLER_PERFORMANCE'],
		detect: 'Valid Tracking Rate below the 95% target (MFN only); "approaching" (≤ 96%) for review.',
		evidence: ['VTR with valid/total shipments', 'Trend vs previous report'],
		gaps: 'Per-shipment carrier/tracking detail is not in the report.'
	},
	{
		key: 'SELLER_ACCOUNT_CREATION', label: 'Seller Account Creation', group: 'growth', coverage: 'none', kind: 'none', autoCase: false, defaultSeverity: 'low',
		sources: [],
		detect: 'Not applicable — there is no Amazon account to connect to yet.',
		evidence: [],
		gaps: 'SP-API needs an existing seller account; verification/registration is outside any API.'
	},
	{
		key: 'FBA_STORAGE_INCREASE', label: 'Storage Increase for FBA', group: 'fba', coverage: 'signal', kind: 'condition', autoCase: false, defaultSeverity: 'medium',
		sources: ['REPORT_FBA_INVENTORY', 'FBA_INVENTORY'],
		detect: 'storage_usage_volume close to storage_limit_volume in GET_FBA_OVERAGE_FEE_CHARGES_DATA (or overage fees charged); aged/excess units from the inventory planning report.',
		evidence: ['Storage limit vs usage by storage type', 'Overage fees', 'Aged / excess units, sell-through', 'Inbound vs fulfillable units'],
		gaps: 'Capacity-increase requests themselves have no API — the case is still filed by hand in Seller Central.'
	},
	{
		key: 'SUSPENDED_ACCOUNT', label: 'Suspended Account', group: 'account', coverage: 'auto', kind: 'condition', autoCase: true, defaultSeverity: 'critical',
		sources: ['SPN_ACCOUNT_STATUS_CHANGED', 'REPORT_SELLER_PERFORMANCE', 'SELLERS_PARTICIPATIONS'],
		detect: 'Account status DEACTIVATED when the fulfilment model is mixed or unknown (otherwise it is filed as FBA/FBM suspension).',
		evidence: ['Status change time + marketplace', 'Full Account Health snapshot', 'Marketplace participation flags', 'Open violations and listing issues']
	},
	{
		key: 'TRADEMARK_APPLICATION', label: 'Trademark Application', group: 'brand', coverage: 'none', kind: 'none', autoCase: false, defaultSeverity: 'low',
		sources: ['EXTERNAL'],
		detect: 'Not in SP-API. Trademark status can come from the trademark office (e.g. USPTO) APIs.',
		evidence: ['Brand names on the seller\'s catalog (Catalog Items) to pre-fill the application'],
		gaps: 'No Amazon API for trademarks or Brand Registry enrollment.'
	},
	{
		key: 'VENDOR_CENTRAL_REVIEW', label: 'Vendor central account review', group: 'account', coverage: 'none', kind: 'none', autoCase: false, defaultSeverity: 'medium',
		sources: [],
		detect: 'Out of scope for a seller connection — Vendor Central accounts authorize separately with vendor roles.',
		evidence: [],
		gaps: 'Would need a separate vendor authorization; vendor APIs have no account-health equivalent.'
	},
	{
		key: 'BRAND_PROTECTION', label: 'Brand Protection', group: 'brand', coverage: 'signal', kind: 'event', autoCase: false, defaultSeverity: 'medium',
		sources: ['REPORT_SELLER_PERFORMANCE', 'SPN_BRANDED_ITEM_CONTENT_CHANGE', 'SPN_ANY_OFFER_CHANGED', 'CATALOG_ITEMS'],
		detect: 'IP complaint counts in the Account Health report; content changes on brand-owned ASINs (BRANDED_ITEM_CONTENT_CHANGE); new sellers on brand ASINs (ANY_OFFER_CHANGED, phase 3).',
		evidence: ['IP complaints received / suspected IP violations', 'Changed attributes on brand ASINs', 'New offers on brand ASINs'],
		gaps: 'No API for Brand Registry, Project Zero or Transparency.'
	},
	{
		key: 'LISTING_CREATION', label: 'Listing Creation', group: 'growth', coverage: 'context', kind: 'none', autoCase: false, defaultSeverity: 'low',
		sources: ['LISTINGS_ITEMS', 'CATALOG_ITEMS'],
		detect: 'A sales request, not an issue.',
		evidence: ['Current catalog size and product types', 'Required attributes for the product type (Product Type Definitions API)']
	},
	{
		key: 'LISTING_OPTIMIZATION', label: 'Listing Optimization', group: 'growth', coverage: 'signal', kind: 'condition', autoCase: false, defaultSeverity: 'low',
		sources: ['LISTINGS_ITEMS', 'CATALOG_ITEMS', 'REPORT_SALES_AND_TRAFFIC'],
		detect: 'Opportunity, not an issue: WARNING-level listing issues (missing/invalid attributes), weak conversion in Sales & Traffic.',
		evidence: ['SKUs with warnings and missing attributes', 'Sessions / conversion per ASIN'],
		gaps: 'A lead for sales, not a case — never auto-cased.'
	},
	{
		key: 'PRIVATE_LABEL_LAUNCH', label: 'Private Label Launch', group: 'growth', coverage: 'context', kind: 'none', autoCase: false, defaultSeverity: 'low',
		sources: ['CATALOG_ITEMS', 'LISTINGS_RESTRICTIONS'],
		detect: 'A sales request, not an issue.',
		evidence: ['Category restrictions for the planned product', 'Comparable catalog items']
	},
	{
		key: 'APLUS_CONTENT', label: 'A+ Content', group: 'growth', coverage: 'signal', kind: 'condition', autoCase: false, defaultSeverity: 'low',
		sources: ['APLUS_CONTENT'],
		detect: 'A+ content documents in REJECTED status (an issue), or brand ASINs with no A+ content (an opportunity).',
		evidence: ['Content document, status, related ASINs', 'Warnings returned by the API (there is no dedicated rejection-reason field)']
	},
	{
		key: 'VIDEO_CONTENT', label: 'Video Content', group: 'growth', coverage: 'none', kind: 'none', autoCase: false, defaultSeverity: 'low',
		sources: [],
		detect: 'No SP-API coverage for product videos.',
		evidence: [],
		gaps: 'Listing (detail page) videos are not exposed. Only A+ media-library video assets have a status (NOT_APPROVED, AVAILABLE, …).'
	}
];

export const ISSUE_TYPE_BY_KEY: ReadonlyMap<IssueTypeKey, IssueTypeDef> = new Map(ISSUE_TYPES.map((t) => [t.key, t]));

export function issueType(key: IssueTypeKey): IssueTypeDef {
	const t = ISSUE_TYPE_BY_KEY.get(key);
	if (!t) throw new Error(`Unknown issue type: ${key}`);
	return t;
}

// ─── Amazon performance targets (Amazon policy, not configuration) ──────────

export const PERFORMANCE_TARGETS = {
	/** Order Defect Rate must stay BELOW 1%. */
	odr: { max: 0.01, warnAt: 0.008 },
	/** Late Shipment Rate must stay BELOW 4% (MFN). */
	lsr: { max: 0.04, warnAt: 0.032 },
	/** Pre-fulfillment Cancel Rate must stay BELOW 2.5% (MFN). */
	pfcr: { max: 0.025, warnAt: 0.02 },
	/** Valid Tracking Rate must stay ABOVE 95% (MFN). */
	vtr: { min: 0.95, warnAt: 0.96 }
} as const;

/**
 * Account Health Rating bands as Seller Central describes them (0–1000):
 * 200+ healthy, 100–199 at risk, 0–99 critical. The report documents
 * ahrScore but publishes no type/range for it, so detectors treat a missing
 * or non-numeric score as "unknown", never as 0.
 */
export const AHR_BANDS = { atRiskBelow: 200, criticalBelow: 100 } as const;

/**
 * AHR point drop that classifies a new violation's impact. DERIVED — Amazon
 * does not publish per-violation impact in the API. Calibrate on real data
 * before auto-casing below "high".
 */
export const AHR_DROP_TIERS = { critical: 100, high: 50, medium: 20 } as const;

/** Category → baseline impact when no AHR delta is available. */
export const POLICY_CATEGORY_IMPACT: Record<string, Exclude<Severity, 'critical'>> = {
	suspectedIntellectualPropertyViolations: 'high',
	receivedIntellectualPropertyComplaints: 'high',
	productAuthenticityCustomerComplaints: 'high',
	productSafetyCustomerComplaints: 'high',
	foodAndProductSafetyIssues: 'high',
	restrictedProductPolicyViolations: 'high',
	customerProductReviewsPolicyViolations: 'high',
	listingPolicyViolations: 'medium',
	productConditionCustomerComplaints: 'medium',
	otherPolicyViolations: 'low',
	documentRequests: 'low'
};
