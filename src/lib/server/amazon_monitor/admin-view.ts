/**
 * Read model for the admin "SP-API Monitoring" tab. Read-only, always scoped to
 * one account. Never selects a token column.
 */
import { sql } from '../db';
import { redactString, redactValue } from '../admin/redact';
import { ISSUE_TYPES, SOURCES } from './catalog';
import { canAffectCustomers, canCreateCases, canWriteSalesforce, getMonitorConfig, validateMonitorConfig } from './config';
import type { ApiCall, TraceStep } from './trace';

const clean = (v: string | null) => (v === null ? null : redactString(v));

export function monitorSwitches() {
	const cfg = getMonitorConfig();
	return {
		enabled: cfg.enabled,
		dryRun: cfg.dryRun,
		customerFacing: cfg.customerFacing,
		customersAffected: canAffectCustomers(cfg),
		salesforceWrites: canWriteSalesforce(cfg) && cfg.syncSalesforce,
		caseCreation: canCreateCases(cfg),
		notifications: cfg.spn.enabled,
		allowlisted: cfg.storeAllowlist?.length ?? null,
		reportMaxAgeHours: cfg.performanceReportMaxAgeHours,
		retentionDays: cfg.snapshotRetentionDays,
		problems: validateMonitorConfig(cfg)
	};
}

export function listMonitorStores(accountId: string) {
	return sql<
		{
			id: string; name: string; marketplaces: string | null; seller_id: string | null; spapi_status: string; checkable: boolean;
			spapi_connected_at: Date | null; spapi_health: string | null; spapi_checked_at: Date | null; spapi_healthy_at: Date | null;
			spapi_error: string | null; spn_health: string | null; account_status: string | null; ahr_score: number | null;
			ahr_status: string | null; performance_at: Date | null; last_scan_at: Date | null; renewal_due_at: Date | null; active_findings: number;
		}[]
	>`
		SELECT s.id, s.name, s.marketplaces, COALESCE(s.spapi_connected_seller_id, s.seller_id) AS seller_id, s.spapi_status,
		       (s.spapi_refresh_token IS NOT NULL AND s.spapi_status IN ('connected', 'error')) AS checkable,
		       s.spapi_connected_at, h.spapi_health, h.spapi_checked_at, h.spapi_healthy_at, h.spapi_error, h.spn_health,
		       h.account_status, h.ahr_score, h.ahr_status, h.performance_at, h.last_scan_at,
		       h.spapi_authorization_expires_at AS renewal_due_at,
		       (SELECT count(*)::int FROM spapi_issue_findings f WHERE f.store_id = s.id AND f.status <> 'resolved') AS active_findings
		FROM stores s
		LEFT JOIN store_amazon_health h ON h.store_id = s.id
		WHERE s.account_id = ${accountId}
		ORDER BY checkable DESC, s.name, s.id
	`;
}

export interface RunRow {
	id: string; job: string; status: string; dry_run: boolean; requested_by: string | null; started_at: Date; finished_at: Date | null;
	error: string | null; stats: Record<string, unknown>; trace: { steps: TraceStep[]; calls: ApiCall[] } | null;
}

/** Everything recorded for one store. The caller has already checked the store belongs to the account. */
export async function storeMonitorDetail(storeId: string) {
	const [findings, changes, events, subscriptions, reports, snapshots, notifications, runs] = await Promise.all([
		sql<
			{
				id: string; issue_type: string; subject_key: string; severity: string; confidence: string; status: string; title: string;
				summary: string | null; evidence: unknown; occurrences: number; first_seen_at: Date; last_seen_at: Date; resolved_at: Date | null;
				sfdc_case_id: string | null; last_case_error: string | null;
			}[]
		>`
			SELECT id, issue_type, subject_key, severity, confidence, status, title, summary, evidence, occurrences,
			       first_seen_at, last_seen_at, resolved_at, sfdc_case_id, last_case_error
			FROM spapi_issue_findings WHERE store_id = ${storeId}
			ORDER BY (status = 'resolved'), last_seen_at DESC LIMIT 100
		`,
		sql<{ id: string; area: string; subject: string; old_value: string | null; new_value: string | null; occurred_at: Date }[]>`
			SELECT id, area, subject, old_value, new_value, occurred_at FROM spapi_monitor_changes
			WHERE store_id = ${storeId} ORDER BY occurred_at DESC LIMIT 200
		`,
		sql<{ id: string; channel: string; event: string; previous_status: string | null; new_status: string; detail: string | null; occurred_at: Date }[]>`
			SELECT id, channel, event, previous_status, new_status, detail, occurred_at FROM spapi_connection_events
			WHERE store_id = ${storeId} ORDER BY occurred_at DESC LIMIT 50
		`,
		sql<{ notification_type: string; status: string; subscription_id: string | null; last_verified_at: Date | null; last_error: string | null }[]>`
			SELECT notification_type, status, subscription_id, last_verified_at, last_error FROM spapi_subscriptions
			WHERE store_id = ${storeId} ORDER BY notification_type
		`,
		sql<{ id: string; report_type: string; status: string; requested_at: Date; completed_at: Date | null; error: string | null }[]>`
			SELECT id, report_type, status, requested_at, completed_at, error FROM spapi_report_requests
			WHERE store_id = ${storeId} ORDER BY requested_at DESC LIMIT 20
		`,
		sql<{ kind: string; captured_at: Date; data: unknown; total: number }[]>`
			SELECT DISTINCT ON (kind) kind, captured_at, data, count(*) OVER (PARTITION BY kind)::int AS total
			FROM spapi_snapshots WHERE store_id = ${storeId} ORDER BY kind, captured_at DESC
		`,
		sql<{ notification_id: string; notification_type: string; event_time: Date | null; received_at: Date; processed_at: Date | null; payload: unknown }[]>`
			SELECT notification_id, notification_type, event_time, received_at, processed_at, payload FROM spapi_notifications
			WHERE store_id = ${storeId} ORDER BY received_at DESC LIMIT 25
		`,
		sql<RunRow[]>`
			SELECT id, job, status, dry_run, requested_by, started_at, finished_at, error, stats, trace FROM job_runs
			WHERE store_id = ${storeId} ORDER BY started_at DESC LIMIT 15
		`
	]);
	return {
		findings: findings.map((f) => ({ ...f, evidence: redactValue(f.evidence), last_case_error: clean(f.last_case_error) })),
		changes: [...changes],
		events: events.map((e) => ({ ...e, detail: clean(e.detail) })),
		subscriptions: subscriptions.map((s) => ({ ...s, last_error: clean(s.last_error) })),
		reports: reports.map((r) => ({ ...r, error: clean(r.error) })),
		snapshots: snapshots.map((s) => ({ ...s, data: redactValue(s.data) })),
		notifications: notifications.map((n) => ({ ...n, payload: redactValue(n.payload) })),
		runs: runs.map((r) => ({ ...r, error: clean(r.error) }))
	};
}

/** Scheduled runs cover every store, so they are shown as platform-wide history. */
export function listScheduledRuns() {
	return sql<RunRow[]>`
		SELECT id, job, status, dry_run, requested_by, started_at, finished_at, error, stats, NULL AS trace FROM job_runs
		WHERE store_id IS NULL ORDER BY started_at DESC LIMIT 15
	`;
}

export async function listMonitorErrors(accountId: string) {
	const rows = await sql<{ id: string; at: Date; source: string; operation: string; message: string }[]>`
		SELECT id, created_at AS at, source, operation, left(error_message, 400) AS message FROM error_log
		WHERE account_id = ${accountId} AND source LIKE 'amazon_monitor%'
		ORDER BY created_at DESC LIMIT 20
	`;
	return rows.map((r) => ({ ...r, message: redactString(r.message) }));
}

/** The "what we track" reference, straight from the catalog the detectors use. */
export function trackingCatalog() {
	return ISSUE_TYPES.map((t) => ({
		key: t.key, label: t.label, coverage: t.coverage, autoCase: t.autoCase, detect: t.detect, evidence: t.evidence,
		gaps: t.gaps ?? null, sources: t.sources.map((s) => ({ label: SOURCES[s].label, phase: SOURCES[s].phase }))
	}));
}
