/**
 * Configuration for Amazon account monitoring: SP-API connection health,
 * SP-API Notifications (SPN), the hourly issue scan and Salesforce case
 * creation.
 *
 * SAFE BY DEFAULT — with no env vars set, nothing runs:
 *   SPAPI_MONITOR_ENABLED=false       master switch; every job returns "skipped"
 *   SPAPI_MONITOR_DRY_RUN=true        detect + record findings locally, write NOTHING to Salesforce
 *   SPAPI_MONITOR_CREATE_CASES=false  a second, separate key for opening Cases (needs DRY_RUN=false too)
 *   SPN_ENABLED=false                 no SQS polling, no subscription management
 *   SPAPI_MONITOR_CUSTOMER_FACING=false  admin-only: nothing a customer can see is changed
 *                                     (no Salesforce writes or Cases, no store status writes)
 *
 * Rollout is therefore: enable → watch findings in dry run → turn on
 * Salesforce status sync → pilot case creation on an allowlist of stores →
 * widen the allowlist. See docs/spapi-investigation.md §8.
 *
 * Amazon policy targets (ODR 1%, LSR 4%, …) are constants in catalog.ts —
 * they are Amazon's numbers, not ours to tune per environment.
 */
import { env } from '$env/dynamic/private';
import { ISSUE_TYPES, type IssueTypeKey } from './catalog';
import { SPN_TYPES } from './spn-types';

/** Notification types we subscribe every connected seller to. */
export const DEFAULT_SPN_NOTIFICATION_TYPES = [
	'ACCOUNT_STATUS_CHANGED',
	'LISTINGS_ITEM_ISSUES_CHANGE',
	'LISTINGS_ITEM_STATUS_CHANGE'
] as const;

/** The marketplaces the monitor watches unless SPAPI_MONITOR_MARKETPLACES says otherwise. */
export const DEFAULT_FOCUS_MARKETPLACES = ['US'] as const;

export interface SpnConfig {
	/** SPN_ENABLED — poll the SQS queue and manage per-seller subscriptions. */
	enabled: boolean;
	/** SPN_AWS_REGION (falls back to AWS_REGION) — region of the SQS queue / EventBridge bus. */
	awsRegion: string;
	/** SPN_AWS_ACCOUNT_ID — only for the one-time EventBridge createDestination. */
	awsAccountId: string | null;
	/**
	 * SPN_SQS_QUEUE_URL — the ONE queue the app polls. SQS-type notifications
	 * land here directly; EventBridge-type notifications are routed here by an
	 * EventBridge rule on the partner event bus (App Runner cannot be pushed to).
	 */
	queueUrl: string | null;
	/** SPN_SQS_QUEUE_ARN — only for the one-time SQS createDestination. */
	queueArn: string | null;
	/** SPN_SQS_DESTINATION_ID — createDestination result for the SQS queue (ACCOUNT_STATUS_CHANGED, …). */
	sqsDestinationId: string | null;
	/** SPN_EVENTBRIDGE_DESTINATION_ID — createDestination result for EventBridge (LISTINGS_ITEM_* types). */
	eventBridgeDestinationId: string | null;
	/** SPN_NOTIFICATION_TYPES — comma-separated; defaults to DEFAULT_SPN_NOTIFICATION_TYPES. */
	notificationTypes: string[];
	/** SPN_SELF_HEAL — recreate a missing subscription during the daily check (default true). */
	selfHeal: boolean;
}

export interface MonitorConfig {
	enabled: boolean;
	dryRun: boolean;
	/** SPAPI_MONITOR_CUSTOMER_FACING — off = results stay in the monitor's own tables, for the admin panel only. */
	customerFacing: boolean;
	createCases: boolean;
	/**
	 * SPAPI_MONITOR_AUTO_CREATE_CASES (default false) — the scan may open Cases by itself.
	 * Off = Cases are opened only when an admin syncs an issue from the SP-API Issues page.
	 */
	autoCreateCases: boolean;
	/**
	 * SPAPI_MONITOR_SYNC_CASE_UPDATES (default true) — after an admin synced an issue, keep the
	 * Amazon section of its Case current. Still needs DRY_RUN=false and CUSTOMER_FACING=true.
	 */
	syncCaseUpdates: boolean;
	/** SPAPI_MONITOR_SYNC_CASE_STATUS (default true) — read the Case back (Status, owner, closed) so the admin pages show how it is handled. Read only. */
	syncCaseStatus: boolean;
	/** SPAPI_MONITOR_MAX_CASE_STATUS_READS_PER_RUN (default 100). */
	maxCaseStatusReadsPerRun: number;
	/** SPAPI_MONITOR_MAX_CASE_UPDATES_PER_RUN (default 25). */
	maxCaseUpdatesPerRun: number;
	/** SPAPI_MONITOR_SYNC_SALESFORCE — push connection status + events to Salesforce (needs DRY_RUN=false). */
	syncSalesforce: boolean;
	/** SPAPI_MONITOR_STORE_ALLOWLIST — comma-separated local store ids; when set, ONLY these stores are processed. */
	storeAllowlist: string[] | null;

	// ── Blast-radius limits ──
	/** SPAPI_MONITOR_MAX_CASES_PER_RUN (default 10). */
	maxCasesPerRun: number;
	/** SPAPI_MONITOR_MAX_CASES_PER_STORE_PER_DAY (default 3). */
	maxCasesPerStorePerDay: number;
	/** SPAPI_MONITOR_MAX_STORES_PER_RUN (default 25) — per job call; the driver loops with a cursor. */
	maxStoresPerRun: number;
	/** SPAPI_MONITOR_RUN_BUDGET_MS (default 45000) — stop starting new stores after this; App Runner caps requests at 120s. */
	runBudgetMs: number;

	// ── Connection check ──
	/** SPAPI_MONITOR_LOST_AFTER_FAILURES (default 2) — consecutive transient failures before "lost". */
	lostAfterFailures: number;
	/** SPAPI_AUTHORIZATION_TTL_DAYS (default 365; 0 disables) — seller authorization lifetime for renewal warnings. */
	authorizationTtlDays: number;
	/** SPAPI_AUTHORIZATION_WARN_DAYS (default 30) — start warning this many days before expiry. */
	authorizationWarnDays: number;

	// ── Issue scan ──
	/**
	 * SPAPI_MONITOR_MARKETPLACES — comma-separated marketplace codes the monitor
	 * watches (default "US"). Reports, listing scans, participations and findings
	 * for any other marketplace are skipped. Widen later by changing this one value.
	 */
	focusMarketplaces: string[];
	/** SPAPI_MONITOR_PERFORMANCE_REPORT_MAX_AGE_HOURS (default 24) — re-request the account health report after this. */
	performanceReportMaxAgeHours: number;
	/** SPAPI_MONITOR_ENRICH (default true) — collect extra Amazon detail for an issue (read-only calls). */
	enrichIssues: boolean;
	/** SPAPI_MONITOR_ENRICH_MAX_SKUS (default 10) — SKUs looked up per issue. */
	enrichmentMaxSkus: number;
	/** SPAPI_MONITOR_ENRICH_MAX_ORDERS (default 5) — orders looked up per claim or chargeback issue (the newest). */
	enrichmentMaxOrders: number;
	/** SPAPI_MONITOR_ENRICH_MAX_AGE_HOURS (default 24) — collect again after this, even when nothing changed. */
	enrichmentMaxAgeHours: number;
	/** SPAPI_MONITOR_ENRICH_DELAY_MS (default 500) — pause between SKUs to stay inside Amazon's rate limits. */
	enrichmentDelayMs: number;
	/** SPAPI_MONITOR_LISTING_PAGES (default 5) — searchListingsItems pages (20 items each) per store per scan. */
	listingIssuePages: number;
	/** SPAPI_MONITOR_REPEAT_WINDOW_DAYS (default 180) — a violation in the same category inside this window is a "repeat". */
	repeatWindowDays: number;
	/** SPAPI_MONITOR_SNAPSHOT_RETENTION_DAYS (default 90). */
	snapshotRetentionDays: number;
	/**
	 * SPAPI_MONITOR_AUTO_CASE_TYPES — comma-separated catalog keys that may open
	 * a Case automatically. Unset = the catalog default (autoCase: true).
	 * "none" = no type opens a case (findings only).
	 */
	autoCaseTypes: ReadonlySet<IssueTypeKey>;

	// ── Salesforce ──
	/** SPAPI_MONITOR_CASE_ORIGIN — Case.Origin value; unset = don't set Origin (restricted picklists reject unknown values). */
	caseOrigin: string | null;

	spn: SpnConfig;
}

type EnvLike = Record<string, string | undefined>;

function bool(raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined || raw.trim() === '') return fallback;
	const v = raw.trim().toLowerCase();
	if (['1', 'true', 'yes', 'on'].includes(v)) return true;
	if (['0', 'false', 'no', 'off'].includes(v)) return false;
	return fallback; // unparseable → the safe default, never "on"
}

function int(raw: string | undefined, fallback: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === '') return fallback;
	const n = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

function list(raw: string | undefined): string[] {
	return (raw ?? '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

function str(raw: string | undefined): string | null {
	const v = raw?.trim();
	return v ? v : null;
}

/** Pure parser — exported for tests. */
export function parseMonitorConfig(e: EnvLike): MonitorConfig {
	const allowlist = list(e.SPAPI_MONITOR_STORE_ALLOWLIST);
	const autoRaw = list(e.SPAPI_MONITOR_AUTO_CASE_TYPES);
	const known = new Set<string>(ISSUE_TYPES.map((t) => t.key));
	const autoCaseTypes: Set<IssueTypeKey> =
		autoRaw.length === 0
			? new Set(ISSUE_TYPES.filter((t) => t.autoCase).map((t) => t.key))
			: autoRaw.length === 1 && autoRaw[0].toLowerCase() === 'none'
				? new Set()
				: new Set(autoRaw.filter((k): k is IssueTypeKey => known.has(k)));

	const types = list(e.SPN_NOTIFICATION_TYPES);
	const focus = [...new Set(list(e.SPAPI_MONITOR_MARKETPLACES).map((c) => c.toUpperCase()))];

	return {
		enabled: bool(e.SPAPI_MONITOR_ENABLED, false),
		dryRun: bool(e.SPAPI_MONITOR_DRY_RUN, true),
		customerFacing: bool(e.SPAPI_MONITOR_CUSTOMER_FACING, false),
		createCases: bool(e.SPAPI_MONITOR_CREATE_CASES, false),
		autoCreateCases: bool(e.SPAPI_MONITOR_AUTO_CREATE_CASES, false),
		syncCaseUpdates: bool(e.SPAPI_MONITOR_SYNC_CASE_UPDATES, true),
		syncCaseStatus: bool(e.SPAPI_MONITOR_SYNC_CASE_STATUS, true),
		maxCaseStatusReadsPerRun: int(e.SPAPI_MONITOR_MAX_CASE_STATUS_READS_PER_RUN, 100, 1, 500),
		maxCaseUpdatesPerRun: int(e.SPAPI_MONITOR_MAX_CASE_UPDATES_PER_RUN, 25, 0, 200),
		syncSalesforce: bool(e.SPAPI_MONITOR_SYNC_SALESFORCE, false),
		storeAllowlist: allowlist.length ? allowlist : null,
		maxCasesPerRun: int(e.SPAPI_MONITOR_MAX_CASES_PER_RUN, 10, 0, 200),
		maxCasesPerStorePerDay: int(e.SPAPI_MONITOR_MAX_CASES_PER_STORE_PER_DAY, 3, 0, 50),
		maxStoresPerRun: int(e.SPAPI_MONITOR_MAX_STORES_PER_RUN, 25, 1, 500),
		runBudgetMs: int(e.SPAPI_MONITOR_RUN_BUDGET_MS, 45_000, 5_000, 100_000),
		lostAfterFailures: int(e.SPAPI_MONITOR_LOST_AFTER_FAILURES, 2, 1, 10),
		authorizationTtlDays: int(e.SPAPI_AUTHORIZATION_TTL_DAYS, 365, 0, 3650),
		authorizationWarnDays: int(e.SPAPI_AUTHORIZATION_WARN_DAYS, 30, 1, 120),
		performanceReportMaxAgeHours: int(e.SPAPI_MONITOR_PERFORMANCE_REPORT_MAX_AGE_HOURS, 24, 1, 168),
		focusMarketplaces: focus.length ? focus : [...DEFAULT_FOCUS_MARKETPLACES],
		enrichIssues: bool(e.SPAPI_MONITOR_ENRICH, true),
		enrichmentMaxSkus: int(e.SPAPI_MONITOR_ENRICH_MAX_SKUS, 10, 1, 50),
		enrichmentMaxOrders: int(e.SPAPI_MONITOR_ENRICH_MAX_ORDERS, 5, 1, 25),
		enrichmentMaxAgeHours: int(e.SPAPI_MONITOR_ENRICH_MAX_AGE_HOURS, 24, 1, 168),
		enrichmentDelayMs: int(e.SPAPI_MONITOR_ENRICH_DELAY_MS, 500, 0, 5000),
		listingIssuePages: int(e.SPAPI_MONITOR_LISTING_PAGES, 5, 0, 50),
		repeatWindowDays: int(e.SPAPI_MONITOR_REPEAT_WINDOW_DAYS, 180, 1, 730),
		snapshotRetentionDays: int(e.SPAPI_MONITOR_SNAPSHOT_RETENTION_DAYS, 90, 7, 730),
		autoCaseTypes,
		caseOrigin: str(e.SPAPI_MONITOR_CASE_ORIGIN),
		spn: {
			enabled: bool(e.SPN_ENABLED, false),
			awsRegion: str(e.SPN_AWS_REGION) ?? str(e.AWS_REGION) ?? 'us-east-1',
			awsAccountId: str(e.SPN_AWS_ACCOUNT_ID),
			queueUrl: str(e.SPN_SQS_QUEUE_URL),
			queueArn: str(e.SPN_SQS_QUEUE_ARN),
			sqsDestinationId: str(e.SPN_SQS_DESTINATION_ID),
			eventBridgeDestinationId: str(e.SPN_EVENTBRIDGE_DESTINATION_ID),
			notificationTypes: types.length ? types : [...DEFAULT_SPN_NOTIFICATION_TYPES],
			selfHeal: bool(e.SPN_SELF_HEAL, true)
		}
	};
}

export function getMonitorConfig(): MonitorConfig {
	return parseMonitorConfig(env as EnvLike);
}

/** The monitor may change things a customer can see (store status, Salesforce records). */
export function canAffectCustomers(cfg: MonitorConfig): boolean {
	return cfg.enabled && !cfg.dryRun && cfg.customerFacing;
}

/** Salesforce writes of any kind (status sync, events, cases) are allowed. */
export function canWriteSalesforce(cfg: MonitorConfig): boolean {
	return canAffectCustomers(cfg);
}

/** Opening Salesforce Cases is allowed — requires every switch. Customers see these Cases. */
export function canCreateCases(cfg: MonitorConfig): boolean {
	return canAffectCustomers(cfg) && cfg.createCases;
}

/**
 * Configuration for a check an admin starts by hand: one store, observe only,
 * whatever the environment says. It reads from Amazon and writes only to the
 * monitor's own tables.
 */
export function manualCheckConfig(cfg: MonitorConfig, storeId: string): MonitorConfig {
	return {
		...cfg,
		enabled: true,
		dryRun: true,
		customerFacing: false,
		createCases: false,
		syncSalesforce: false,
		storeAllowlist: [storeId],
		spn: { ...cfg.spn, selfHeal: false }
	};
}

/** Store passes the pilot allowlist (no allowlist = every store). */
export function storeAllowed(cfg: MonitorConfig, storeId: string): boolean {
	return !cfg.storeAllowlist || cfg.storeAllowlist.includes(storeId);
}

/**
 * Human-readable configuration problems. Jobs refuse to run the affected part
 * (never the whole app) and report these in their response + job_runs.stats.
 */
export function validateMonitorConfig(cfg: MonitorConfig): string[] {
	const problems: string[] = [];
	if ((cfg.createCases || cfg.syncSalesforce) && !cfg.customerFacing) {
		problems.push('SPAPI_MONITOR_CUSTOMER_FACING is off (admin-only) — no Salesforce records or cases will be written.');
	}
	if (cfg.createCases && cfg.dryRun) {
		problems.push('SPAPI_MONITOR_CREATE_CASES is on but SPAPI_MONITOR_DRY_RUN is still true — no cases will be created.');
	}
	if (cfg.syncSalesforce && cfg.dryRun) {
		problems.push('SPAPI_MONITOR_SYNC_SALESFORCE is on but SPAPI_MONITOR_DRY_RUN is still true — Salesforce will not be updated.');
	}
	if (cfg.spn.enabled) {
		if (!cfg.spn.queueUrl) problems.push('SPN_ENABLED is on but SPN_SQS_QUEUE_URL is not set.');
		for (const type of cfg.spn.notificationTypes) {
			const def = SPN_TYPES[type];
			if (!def) {
				problems.push(`SPN_NOTIFICATION_TYPES: "${type}" is not in the SPN_TYPES registry (notifications.ts) — skipped.`);
				continue;
			}
			if (!spnDestinationFor(cfg.spn, type)) {
				const v = def.destination === 'SQS' ? 'SPN_SQS_DESTINATION_ID' : 'SPN_EVENTBRIDGE_DESTINATION_ID';
				problems.push(`${type} is delivered via ${def.destination} but ${v} is not set — run the one-time createDestination step first.`);
			}
		}
	}
	return problems;
}

/** Destination id a notification type must be subscribed to, or null if not configured / unknown type. */
export function spnDestinationFor(spn: SpnConfig, type: string): string | null {
	const def = SPN_TYPES[type];
	if (!def) return null;
	return def.destination === 'SQS' ? spn.sqsDestinationId : spn.eventBridgeDestinationId;
}

/** An admin may sync an issue to a new Salesforce Case from the admin pages. */
export function canAdminSyncCases(cfg: MonitorConfig): boolean {
	return canCreateCases(cfg);
}

/** The scan may keep the Case of an admin-synced issue current. */
export function canUpdateSyncedCases(cfg: MonitorConfig): boolean {
	return canWriteSalesforce(cfg) && cfg.syncCaseUpdates;
}

/** Why the sync button is unavailable, in plain words; null when it is available. */
export function adminSyncBlockedReason(cfg: MonitorConfig): string | null {
	if (!cfg.enabled) return 'Monitoring is off (SPAPI_MONITOR_ENABLED).';
	if (cfg.dryRun) return 'Dry run is on (SPAPI_MONITOR_DRY_RUN), so nothing is written to Salesforce.';
	if (!cfg.customerFacing) return 'Customer-facing mode is off (SPAPI_MONITOR_CUSTOMER_FACING). Cases appear in the customer Cases tab, so this stays blocked until you turn it on.';
	if (!cfg.createCases) return 'Case creation is off (SPAPI_MONITOR_CREATE_CASES).';
	return null;
}
