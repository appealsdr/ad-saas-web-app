/**
 * Read model for the admin "SP-API Monitoring" page: is the monitor running,
 * what it costs in Amazon calls, what fails, and how issues are being handled.
 * Read-only and platform-wide. Never selects a token column; error text is redacted.
 */
import { sql } from '../db';
import { redactString } from '../admin/redact';
import { JOB_NAMES, type JobName } from './jobs';
import { isMissingIssueSchema } from './issue-admin';

export { isMissingIssueSchema };

/** How long without a successful run before a job is called late. Scheduled jobs run about this often. */
export const JOB_EXPECTED_MINUTES: Record<JobName, number> = { 'spapi-issue-scan': 60, 'spapi-connection-check': 24 * 60, 'spn-drain': 15 };
/** Late after this many missed intervals. */
export const LATE_AFTER_INTERVALS = 3;

export interface JobHealth {
	job: JobName;
	lastRunAt: Date | null;
	lastStatus: string | null;
	lastSuccessAt: Date | null;
	lastError: string | null;
	runs24h: number;
	failed24h: number;
	skipped24h: number;
	avgSeconds24h: number | null;
	/** ok = a recent success; late = no success within the limit; never = no run recorded */
	state: 'ok' | 'late' | 'never';
}

export interface UsageRow { operation: string; calls: number; errors: number; throttled: number; auth: number; avgMs: number | null; maxMs: number }
export interface UsageHour { hour: string; calls: number; errors: number }

export interface MonitoringData {
	jobs: JobHealth[];
	runStats24h: Record<string, number>;
	usage: { totalCalls24h: number; errors24h: number; throttled24h: number; auth24h: number; calls7d: number; byOperation: UsageRow[]; byHour: UsageHour[] };
	errors: { count24h: number; count7d: number; bySource: { source: string; operation: string; n: number; last: Date }[]; recent: { id: string; at: Date; source: string; operation: string; message: string }[] };
	stores: { total: number; healthy: number; degraded: number; lost: number; unknown: number; neverScanned: number; staleScan: { store_id: string; name: string; last_scan_at: Date | null; health: string | null }[]; problems: { store_id: string; name: string; health: string; code: string | null; error: string | null; since: Date | null }[] };
	handling: {
		waiting: number; oldestWaitingHours: number | null; withCase: number; caseOpen: number; caseClosed: number; closedButActive: number; syncFailures: number;
		avgHoursToCase: number | null; avgHoursCaseOpen: number | null; resolved7d: number;
		events24h: { event_type: string; n: number }[]; adminActions30d: { actor: string; n: number }[]; salesforce24h: { updates: number; errors: number };
	};
	spn: { received24h: number; unprocessed: number; unmatched: number; oldestUnprocessedMinutes: number | null };
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const NUMERIC_STATS = ['stores_scanned', 'cases_created', 'cases_would_create', 'comments_added', 'enrichments_collected', 'enrichment_errors', 'enrichment_skipped_time', 'store_errors', 'finance_errors', 'case_errors', 'case_status_read', 'case_status_changed', 'case_status_errors', 'case_refresh_updated', 'case_refresh_error'];

export async function monitoringData(): Promise<MonitoringData> {
	const [runs, usageOp, usageHour, errTotals, errBySource, errRecent, storeHealth, storeProblems, storeStale, handling, caseStat, events, actions, sfEvents, spn, caseTimes] = await Promise.all([
		sql<{ job: string; status: string; started_at: Date; finished_at: Date | null; error: string | null; stats: Record<string, unknown> }[]>`
			SELECT job, status, started_at, finished_at, error, stats FROM job_runs WHERE store_id IS NULL AND started_at > now() - interval '7 days' ORDER BY started_at DESC LIMIT 2000`,
		sql<{ operation: string; calls: number; errors: number; throttled: number; auth: number; ms: number; max: number }[]>`
			SELECT operation, sum(calls)::int AS calls,
			       sum(calls) FILTER (WHERE status_class <> '2xx')::int AS errors, COALESCE(sum(calls) FILTER (WHERE status_class = '429'), 0)::int AS throttled,
			       COALESCE(sum(calls) FILTER (WHERE status_class = 'auth'), 0)::int AS auth, sum(total_ms)::float AS ms, max(max_ms)::int AS max
			FROM spapi_api_usage WHERE hour > now() - interval '24 hours' GROUP BY operation ORDER BY sum(calls) DESC`,
		sql<{ hour: Date; calls: number; errors: number }[]>`
			SELECT hour, sum(calls)::int AS calls, COALESCE(sum(calls) FILTER (WHERE status_class <> '2xx'), 0)::int AS errors
			FROM spapi_api_usage WHERE hour > now() - interval '24 hours' GROUP BY hour ORDER BY hour`,
		sql<{ d1: number; d7: number; calls7d: number }[]>`
			SELECT count(*) FILTER (WHERE created_at > now() - interval '24 hours')::int AS d1, count(*)::int AS d7,
			       (SELECT COALESCE(sum(calls), 0)::int FROM spapi_api_usage WHERE hour > now() - interval '7 days') AS calls7d
			FROM error_log WHERE source LIKE 'amazon_monitor%' AND created_at > now() - interval '7 days'`,
		sql<{ source: string; operation: string; n: number; last: Date }[]>`
			SELECT source, operation, count(*)::int AS n, max(created_at) AS last FROM error_log
			WHERE source LIKE 'amazon_monitor%' AND created_at > now() - interval '24 hours' GROUP BY source, operation ORDER BY n DESC, last DESC LIMIT 10`,
		sql<{ id: string; at: Date; source: string; operation: string; message: string }[]>`
			SELECT id, created_at AS at, source, operation, left(error_message, 300) AS message FROM error_log
			WHERE source LIKE 'amazon_monitor%' ORDER BY created_at DESC LIMIT 15`,
		sql<{ health: string | null; n: number }[]>`
			SELECT h.spapi_health AS health, count(*)::int AS n FROM stores s LEFT JOIN store_amazon_health h ON h.store_id = s.id
			WHERE s.spapi_status IN ('connected', 'error') GROUP BY h.spapi_health`,
		sql<{ store_id: string; name: string; health: string; code: string | null; error: string | null; since: Date | null }[]>`
			SELECT s.id AS store_id, s.name, h.spapi_health AS health, h.spapi_error_code AS code, left(h.spapi_error, 200) AS error, h.spapi_healthy_at AS since
			FROM stores s JOIN store_amazon_health h ON h.store_id = s.id WHERE h.spapi_health IN ('degraded', 'lost')
			ORDER BY (h.spapi_health = 'lost') DESC, h.spapi_failure_count DESC LIMIT 10`,
		sql<{ store_id: string; name: string; last_scan_at: Date | null; health: string | null }[]>`
			SELECT s.id AS store_id, s.name, h.last_scan_at, h.spapi_health AS health FROM stores s LEFT JOIN store_amazon_health h ON h.store_id = s.id
			WHERE s.spapi_status = 'connected' AND (h.last_scan_at IS NULL OR h.last_scan_at < now() - interval '6 hours') AND COALESCE(h.spapi_health, 'unknown') NOT IN ('lost', 'not_connected')
			ORDER BY h.last_scan_at NULLS FIRST LIMIT 10`,
		sql<{ waiting: number; oldest: number | null; with_case: number; fails: number; resolved7d: number }[]>`
			SELECT count(*) FILTER (WHERE status IN ('open', 'review'))::int AS waiting,
			       EXTRACT(EPOCH FROM (now() - min(first_seen_at) FILTER (WHERE status IN ('open', 'review')))) / 3600 AS oldest,
			       count(*) FILTER (WHERE sfdc_case_id IS NOT NULL)::int AS with_case,
			       count(*) FILTER (WHERE last_case_error IS NOT NULL AND status <> 'resolved')::int AS fails,
			       count(*) FILTER (WHERE status = 'resolved' AND resolved_at > now() - interval '7 days')::int AS resolved7d
			FROM spapi_issue_findings`,
		sql<{ closed: boolean | null; active: boolean; n: number }[]>`
			SELECT sf_case_closed AS closed, (status <> 'resolved') AS active, count(*)::int AS n FROM spapi_issue_findings WHERE sfdc_case_id IS NOT NULL GROUP BY 1, 2`,
		sql<{ event_type: string; n: number }[]>`
			SELECT event_type, count(*)::int AS n FROM spapi_issue_events WHERE occurred_at > now() - interval '24 hours' GROUP BY event_type ORDER BY n DESC`,
		sql<{ actor: string; n: number }[]>`
			SELECT actor, count(*)::int AS n FROM spapi_issue_events WHERE actor LIKE 'admin:%' AND occurred_at > now() - interval '30 days' GROUP BY actor ORDER BY n DESC LIMIT 10`,
		sql<{ updates: number; errors: number }[]>`
			SELECT count(*) FILTER (WHERE event_type IN ('sf_update_sent', 'synced_to_sf'))::int AS updates, count(*) FILTER (WHERE event_type = 'sf_error')::int AS errors
			FROM spapi_issue_events WHERE occurred_at > now() - interval '24 hours'`,
		sql<{ received: number; unprocessed: number; unmatched: number; oldest: number | null }[]>`
			SELECT count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS received,
			       count(*) FILTER (WHERE processed_at IS NULL)::int AS unprocessed, count(*) FILTER (WHERE store_id IS NULL)::int AS unmatched,
			       EXTRACT(EPOCH FROM (now() - min(received_at) FILTER (WHERE processed_at IS NULL))) / 60 AS oldest
			FROM spapi_notifications`,
		sql<{ to_case: number | null; open_for: number | null }[]>`
			SELECT AVG(EXTRACT(EPOCH FROM (case_created_at - first_seen_at)) / 3600) FILTER (WHERE case_created_at > now() - interval '90 days') AS to_case,
			       AVG(EXTRACT(EPOCH FROM (sf_case_closed_at - case_created_at)) / 3600) FILTER (WHERE sf_case_closed AND sf_case_closed_at > now() - interval '90 days' AND case_created_at IS NOT NULL) AS open_for
			FROM spapi_issue_findings`
	]);

	const now = Date.now();
	const day = now - 24 * 3_600_000;
	const jobs: JobHealth[] = JOB_NAMES.map((job) => {
		const mine = runs.filter((r) => r.job === job);
		const last = mine[0] ?? null;
		const lastOk = mine.find((r) => r.status === 'succeeded') ?? null;
		const recent = mine.filter((r) => r.started_at.getTime() > day);
		const durations = recent.filter((r) => r.finished_at && r.status !== 'skipped').map((r) => (r.finished_at!.getTime() - r.started_at.getTime()) / 1000);
		const limit = JOB_EXPECTED_MINUTES[job] * LATE_AFTER_INTERVALS * 60_000;
		return {
			job, lastRunAt: last?.started_at ?? null, lastStatus: last?.status ?? null, lastSuccessAt: lastOk?.started_at ?? null,
			lastError: last?.error ? redactString(last.error).slice(0, 300) : null,
			runs24h: recent.length, failed24h: recent.filter((r) => r.status === 'failed').length, skipped24h: recent.filter((r) => r.status === 'skipped').length,
			avgSeconds24h: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
			state: !last ? 'never' : lastOk && now - lastOk.started_at.getTime() <= limit ? 'ok' : 'late'
		};
	});
	const runStats24h: Record<string, number> = {};
	for (const r of runs.filter((r) => r.started_at.getTime() > day)) {
		for (const k of NUMERIC_STATS) if (typeof r.stats?.[k] === 'number') runStats24h[k] = (runStats24h[k] ?? 0) + (r.stats[k] as number);
	}

	const total = (k: 'calls' | 'errors' | 'throttled' | 'auth') => usageOp.reduce((a, r) => a + (r[k] ?? 0), 0);
	const hv = (k: string) => storeHealth.filter((h) => (h.health ?? 'unknown') === k).reduce((a, r) => a + r.n, 0);
	const h = handling[0];
	const cs = (pred: (r: (typeof caseStat)[number]) => boolean) => caseStat.filter(pred).reduce((a, r) => a + r.n, 0);
	return {
		jobs, runStats24h,
		usage: {
			totalCalls24h: total('calls'), errors24h: total('errors'), throttled24h: total('throttled'), auth24h: total('auth'), calls7d: errTotals[0]?.calls7d ?? 0,
			byOperation: usageOp.map((r) => ({ operation: r.operation, calls: r.calls, errors: r.errors ?? 0, throttled: r.throttled, auth: r.auth, avgMs: r.calls ? r.ms / r.calls : null, maxMs: r.max })),
			byHour: usageHour.map((r) => ({ hour: r.hour.toISOString(), calls: r.calls, errors: r.errors }))
		},
		errors: { count24h: errTotals[0]?.d1 ?? 0, count7d: errTotals[0]?.d7 ?? 0, bySource: errBySource, recent: errRecent.map((r) => ({ ...r, message: redactString(r.message) })) },
		stores: {
			total: storeHealth.reduce((a, r) => a + r.n, 0), healthy: hv('healthy'), degraded: hv('degraded'), lost: hv('lost'), unknown: hv('unknown') + hv('not_connected'),
			neverScanned: storeStale.filter((s) => s.last_scan_at === null).length, staleScan: storeStale, problems: storeProblems
		},
		handling: {
			waiting: h?.waiting ?? 0, oldestWaitingHours: num(h?.oldest), withCase: h?.with_case ?? 0,
			caseOpen: cs((r) => r.closed === false), caseClosed: cs((r) => r.closed === true), closedButActive: cs((r) => r.closed === true && r.active),
			syncFailures: h?.fails ?? 0, avgHoursToCase: num(caseTimes[0]?.to_case), avgHoursCaseOpen: num(caseTimes[0]?.open_for), resolved7d: h?.resolved7d ?? 0,
			events24h: events, adminActions30d: actions, salesforce24h: { updates: sfEvents[0]?.updates ?? 0, errors: sfEvents[0]?.errors ?? 0 }
		},
		spn: { received24h: spn[0]?.received ?? 0, unprocessed: spn[0]?.unprocessed ?? 0, unmatched: spn[0]?.unmatched ?? 0, oldestUnprocessedMinutes: num(spn[0]?.oldest) }
	};
}
