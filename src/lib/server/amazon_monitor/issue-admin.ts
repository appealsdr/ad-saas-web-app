/**
 * Read model for the admin "SP-API Issues" pages: the cross-store list, the
 * overview and handling numbers, and one issue with its history.
 * Read-only. Never selects a token column. Admin pages only.
 */
import { sql } from '../db';
import { redactValue } from '../admin/redact';
import { ISSUE_TYPE_BY_KEY, ISSUE_TYPES, type IssueTypeKey } from './catalog';
import { referenceFor, type IssueReference } from './references';
import { ENRICHABLE_TYPES } from './enrichment';

export const ISSUE_STATUSES = ['open', 'review', 'case_created', 'linked_existing', 'suppressed', 'resolved'] as const;
export const ISSUE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
/** Statuses where nobody has dealt with the issue yet. */
export const WAITING_STATUSES = ['open', 'review'] as const;

export interface IssueFilters {
	status: string | null;
	severity: string | null;
	type: string | null;
	storeId: string | null;
	/** 'yes' = has a Salesforce Case, 'no' = not synced, 'closed' = Case closed while the issue is still reported */
	synced: 'yes' | 'no' | 'closed' | null;
	page: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PAGE_SIZE = 50;

export function parseIssueFilters(p: URLSearchParams): IssueFilters {
	const pick = <T extends string>(v: string | null, allowed: readonly T[]): T | null => (v && (allowed as readonly string[]).includes(v) ? (v as T) : null);
	const storeId = p.get('store');
	const page = Number.parseInt(p.get('page') ?? '1', 10);
	return {
		status: pick(p.get('status'), ISSUE_STATUSES),
		severity: pick(p.get('severity'), ISSUE_SEVERITIES),
		type: pick(p.get('type'), ISSUE_TYPES.map((t) => t.key)),
		storeId: storeId && UUID.test(storeId) ? storeId : null,
		synced: pick(p.get('synced'), ['yes', 'no', 'closed'] as const),
		page: Number.isFinite(page) && page > 0 ? Math.min(page, 1000) : 1
	};
}

export interface IssueRow {
	id: string; store_id: string; store_name: string; account_id: string; issue_type: string; type_label: string;
	severity: string; confidence: string; status: string; title: string; occurrences: number;
	first_seen_at: Date; last_seen_at: Date; resolved_at: Date | null; sfdc_case_id: string | null; last_case_error: string | null;
	sf_case_status: string | null; sf_case_closed: boolean | null;
}

export async function listIssues(f: IssueFilters): Promise<{ rows: IssueRow[]; hasMore: boolean }> {
	const where = sql`TRUE
		${f.status ? sql`AND f.status = ${f.status}` : f.severity || f.type || f.storeId || f.synced ? sql`` : sql`AND f.status <> 'resolved'`}
		${f.severity ? sql`AND f.severity = ${f.severity}` : sql``}
		${f.type ? sql`AND f.issue_type = ${f.type}` : sql``}
		${f.storeId ? sql`AND f.store_id = ${f.storeId}` : sql``}
		${f.synced === 'yes' ? sql`AND f.sfdc_case_id IS NOT NULL` : f.synced === 'no' ? sql`AND f.sfdc_case_id IS NULL` : f.synced === 'closed' ? sql`AND f.sf_case_closed IS TRUE AND f.status <> 'resolved'` : sql``}`;
	const rows = await sql<Omit<IssueRow, 'type_label'>[]>`
		SELECT f.id, f.store_id, s.name AS store_name, s.account_id, f.issue_type, f.severity, f.confidence, f.status, f.title,
		       f.occurrences, f.first_seen_at, f.last_seen_at, f.resolved_at, f.sfdc_case_id, f.last_case_error, f.sf_case_status, f.sf_case_closed
		FROM spapi_issue_findings f JOIN stores s ON s.id = f.store_id
		WHERE ${where}
		ORDER BY (f.status = 'resolved'),
		         CASE f.severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC,
		         f.last_seen_at DESC
		LIMIT ${PAGE_SIZE + 1} OFFSET ${(f.page - 1) * PAGE_SIZE}
	`;
	return {
		rows: rows.slice(0, PAGE_SIZE).map((r) => ({ ...r, type_label: ISSUE_TYPE_BY_KEY.get(r.issue_type as IssueTypeKey)?.label ?? r.issue_type })),
		hasMore: rows.length > PAGE_SIZE
	};
}

export interface Overview {
	bySeverity: Record<string, number>;
	byStatus: Record<string, number>;
	waiting: number;
	oldestWaitingHours: number | null;
	ageBuckets: { under1d: number; d1to3: number; over3d: number };
	synced: number;
	syncedUpdatedLast24h: number;
	/** Cases closed in Salesforce while Amazon still reports the issue. */
	closedButActive: number;
	/** Cases a technician has not touched since they were opened (status still New). */
	caseStatuses: { status: string; n: number }[];
	resolved7d: number;
	resolved30d: number;
	syncFailures: number;
	avgHoursToSync: number | null;
	topTypes: { issue_type: string; label: string; n: number }[];
	topStores: { store_id: string; name: string; n: number }[];
	adminActions30d: { actor: string; n: number }[];
	stores: { connected: number; healthy: number; degraded: number; lost: number };
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function issueOverview(): Promise<Overview> {
	const [sev, stat, wait, synced, resolved, fails, avg, types, stores, actions, health, caseStat] = await Promise.all([
		sql<{ severity: string; n: number }[]>`SELECT severity, count(*)::int AS n FROM spapi_issue_findings WHERE status <> 'resolved' GROUP BY severity`,
		sql<{ status: string; n: number }[]>`SELECT status, count(*)::int AS n FROM spapi_issue_findings GROUP BY status`,
		sql<{ n: number; oldest: number | null; u1: number; d13: number; o3: number }[]>`
			SELECT count(*)::int AS n,
			       EXTRACT(EPOCH FROM (now() - min(first_seen_at))) / 3600 AS oldest,
			       count(*) FILTER (WHERE first_seen_at > now() - interval '1 day')::int AS u1,
			       count(*) FILTER (WHERE first_seen_at <= now() - interval '1 day' AND first_seen_at > now() - interval '3 days')::int AS d13,
			       count(*) FILTER (WHERE first_seen_at <= now() - interval '3 days')::int AS o3
			FROM spapi_issue_findings WHERE status IN ('open', 'review')`,
		sql<{ n: number; recent: number }[]>`
			SELECT count(*)::int AS n,
			       (SELECT count(DISTINCT finding_id)::int FROM spapi_issue_events WHERE event_type = 'sf_update_sent' AND occurred_at > now() - interval '24 hours') AS recent
			FROM spapi_issue_findings WHERE sfdc_case_id IS NOT NULL`,
		sql<{ d7: number; d30: number }[]>`
			SELECT count(*) FILTER (WHERE resolved_at > now() - interval '7 days')::int AS d7,
			       count(*) FILTER (WHERE resolved_at > now() - interval '30 days')::int AS d30
			FROM spapi_issue_findings WHERE status = 'resolved'`,
		sql<{ n: number }[]>`SELECT count(*)::int AS n FROM spapi_issue_findings WHERE last_case_error IS NOT NULL AND status <> 'resolved'`,
		sql<{ avg: number | null }[]>`
			SELECT AVG(EXTRACT(EPOCH FROM (case_created_at - first_seen_at)) / 3600) AS avg
			FROM spapi_issue_findings WHERE case_created_at IS NOT NULL AND case_created_at > now() - interval '90 days'`,
		sql<{ issue_type: string; n: number }[]>`
			SELECT issue_type, count(*)::int AS n FROM spapi_issue_findings WHERE status <> 'resolved' GROUP BY issue_type ORDER BY n DESC LIMIT 5`,
		sql<{ store_id: string; name: string; n: number }[]>`
			SELECT f.store_id, s.name, count(*)::int AS n FROM spapi_issue_findings f JOIN stores s ON s.id = f.store_id
			WHERE f.status <> 'resolved' GROUP BY f.store_id, s.name ORDER BY n DESC LIMIT 5`,
		sql<{ actor: string; n: number }[]>`
			SELECT actor, count(*)::int AS n FROM spapi_issue_events
			WHERE actor LIKE 'admin:%' AND occurred_at > now() - interval '30 days' GROUP BY actor ORDER BY n DESC LIMIT 10`,
		sql<{ spapi_health: string | null; n: number }[]>`
			SELECT h.spapi_health, count(*)::int AS n FROM stores s LEFT JOIN store_amazon_health h ON h.store_id = s.id
			WHERE s.spapi_status IN ('connected', 'error') GROUP BY h.spapi_health`,
		sql<{ status: string | null; closed: boolean | null; active: boolean; n: number }[]>`
			SELECT sf_case_status AS status, sf_case_closed AS closed, (status <> 'resolved') AS active, count(*)::int AS n
			FROM spapi_issue_findings WHERE sfdc_case_id IS NOT NULL GROUP BY 1, 2, 3`
	]);
	const count = (rows: { n: number }[]) => rows.reduce((a, r) => a + r.n, 0);
	const healthOf = (k: string) => health.filter((h) => h.spapi_health === k).reduce((a, r) => a + r.n, 0);
	return {
		bySeverity: Object.fromEntries(sev.map((r) => [r.severity, r.n])),
		byStatus: Object.fromEntries(stat.map((r) => [r.status, r.n])),
		waiting: wait[0]?.n ?? 0,
		oldestWaitingHours: num(wait[0]?.oldest),
		ageBuckets: { under1d: wait[0]?.u1 ?? 0, d1to3: wait[0]?.d13 ?? 0, over3d: wait[0]?.o3 ?? 0 },
		synced: synced[0]?.n ?? 0,
		syncedUpdatedLast24h: synced[0]?.recent ?? 0,
		closedButActive: caseStat.filter((r) => r.closed && r.active).reduce((a, r) => a + r.n, 0),
		caseStatuses: Object.entries(caseStat.reduce<Record<string, number>>((m, r) => { const k = r.status ?? 'Not read yet'; m[k] = (m[k] ?? 0) + r.n; return m; }, {})).map(([status, n]) => ({ status, n })).sort((a, b) => b.n - a.n),
		resolved7d: resolved[0]?.d7 ?? 0,
		resolved30d: resolved[0]?.d30 ?? 0,
		syncFailures: fails[0]?.n ?? 0,
		avgHoursToSync: num(avg[0]?.avg),
		topTypes: types.map((t) => ({ ...t, label: ISSUE_TYPE_BY_KEY.get(t.issue_type as IssueTypeKey)?.label ?? t.issue_type })),
		topStores: stores,
		adminActions30d: actions,
		stores: { connected: count(health), healthy: healthOf('healthy'), degraded: healthOf('degraded'), lost: healthOf('lost') }
	};
}

export interface IssueEventRow {
	id: string; event_type: string; actor: string; before: unknown; after: unknown; reason: unknown; source_ref: unknown; occurred_at: Date;
}

export interface IssueDetail {
	issue: IssueRow & {
		summary: string | null; evidence: unknown; sources: string[]; case_created_at: Date | null; case_attempts: number; account_name: string | null;
		sf_sync_origin: string | null; sf_synced_by: string | null; sf_synced_at: Date | null; sf_last_sent_at: Date | null; sf_update_error: string | null;
		sf_case_status: string | null; sf_case_closed: boolean | null; sf_case_closed_at: Date | null; sf_case_owner: string | null; sf_case_modified_at: Date | null; sf_status_checked_at: Date | null; sf_status_error: string | null;
	};
	events: IssueEventRow[];
	reference: IssueReference;
	enrichable: boolean;
	related: { id: string; title: string; status: string; severity: string }[];
}

export async function issueDetail(id: string): Promise<IssueDetail | null> {
	if (!UUID.test(id)) return null;
	const [row] = await sql<(Omit<IssueRow, 'type_label'> & {
		summary: string | null; evidence: unknown; sources: string[]; case_created_at: Date | null; case_attempts: number; account_name: string | null;
		sf_sync_origin: string | null; sf_synced_by: string | null; sf_synced_at: Date | null; sf_last_sent_at: Date | null; sf_update_error: string | null;
		sf_case_status: string | null; sf_case_closed: boolean | null; sf_case_closed_at: Date | null; sf_case_owner: string | null; sf_case_modified_at: Date | null; sf_status_checked_at: Date | null; sf_status_error: string | null;
	})[]>`
		SELECT f.id, f.store_id, s.name AS store_name, s.account_id, a.name AS account_name, f.issue_type, f.severity, f.confidence, f.status,
		       f.title, f.summary, f.evidence, f.sources, f.occurrences, f.first_seen_at, f.last_seen_at, f.resolved_at,
		       f.sfdc_case_id, f.last_case_error, f.case_created_at, f.case_attempts,
		       f.sf_sync_origin, f.sf_synced_by, f.sf_synced_at, f.sf_last_sent_at, f.sf_update_error,
		       f.sf_case_status, f.sf_case_closed, f.sf_case_closed_at, f.sf_case_owner, f.sf_case_modified_at, f.sf_status_checked_at, f.sf_status_error
		FROM spapi_issue_findings f JOIN stores s ON s.id = f.store_id LEFT JOIN accounts a ON a.id = s.account_id
		WHERE f.id = ${id}
	`;
	if (!row) return null;
	const [events, related] = await Promise.all([
		sql<IssueEventRow[]>`
			SELECT id, event_type, actor, before, after, reason, source_ref, occurred_at
			FROM spapi_issue_events WHERE finding_id = ${id} ORDER BY occurred_at DESC, id LIMIT 200`,
		sql<{ id: string; title: string; status: string; severity: string }[]>`
			SELECT id, title, status, severity FROM spapi_issue_findings
			WHERE store_id = ${row.store_id} AND id <> ${id} AND status <> 'resolved' ORDER BY last_seen_at DESC LIMIT 10`
	]);
	const type = row.issue_type as IssueTypeKey;
	return {
		issue: { ...row, type_label: ISSUE_TYPE_BY_KEY.get(type)?.label ?? row.issue_type, evidence: redactValue(row.evidence) },
		events: events.map((e) => ({ ...e, before: redactValue(e.before), after: redactValue(e.after), reason: redactValue(e.reason), source_ref: redactValue(e.source_ref) })),
		reference: referenceFor(type, row.evidence),
		enrichable: ENRICHABLE_TYPES.has(row.issue_type),
		related
	};
}

/** Postgres "undefined table": migration 054 has not been applied here. */
export const isMissingIssueSchema = (e: unknown) => ['42P01', '42703'].includes(String((e as { code?: string } | null)?.code));

export function issueTypeOptions(): { key: string; label: string }[] {
	return ISSUE_TYPES.map((t) => ({ key: t.key, label: t.label }));
}
