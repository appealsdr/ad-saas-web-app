/**
 * Admin-driven Salesforce sync for one SP-API issue, and the automatic
 * refresh of the Case afterwards.
 *
 *   admin clicks "Sync to Salesforce"  →  syncIssueToCase    (creates the Case, or links an open one)
 *   later scans see the issue change   →  refreshSyncedCase   (rewrites only the monitor block of the
 *                                                              Description; people's text is kept)
 *
 * Nothing here runs unless every switch allows it (config.ts: canAdminSyncCases /
 * canUpdateSyncedCases). Every outcome is written to spapi_issue_events.
 * Best-effort like salesforce-sync.ts: returns a result, never throws into a job.
 */
import { sql } from '../db';
import { sfdcQuery, sobjectUpdate } from '../salesforce/client';
import { getCaseCustomRecordTypeId } from '../salesforce/service-cases';
import { soqlString } from '../salesforce/soql';
import { describeError, logError } from '../error_log';
import { adminSyncBlockedReason, canAdminSyncCases, canUpdateSyncedCases, getMonitorConfig, type MonitorConfig } from './config';
import { issueType, type IssueTypeKey, type Severity, type SourceKey } from './catalog';
import { ADMIN_SYNC_CASE_ORIGIN, buildCasePayload, buildLinkedComment, buildMonitorBlock, buildUpdateComment, contentHash, mergeMonitorBlock, type CaseContext } from './case-builder';
import { referenceFor } from './references';
import { SF_CASE_FIELDS } from './sf-schema';
import { recordIssueEvents } from './issue-events';
import { acquireLease, releaseLease } from './jobs';
import { addCaseComment, findOpenCase, upsertCase } from './salesforce-sync';
import type { PerformanceSnapshot } from './performance';

export type SyncResult = { ok: true; caseId: string; linkedExisting: boolean } | { ok: false; error: string };
export type RefreshOutcome = 'updated' | 'unchanged' | 'skipped_closed' | 'skipped_no_case' | 'error';

const EVENT_LABEL: Record<string, string> = {
	detected: 'Detected', updated: 'Updated', severity_changed: 'Severity changed', escalated: 'Escalated', evidence_added: 'New evidence',
	resolved: 'Resolved', reopened: 'Reopened', suppressed: 'Suppressed', enriched: 'Extra detail collected', note: 'Note'
};
const SF_EVENT_TYPES = new Set(['synced_to_sf', 'sf_update_sent', 'sf_error']);
const LEASE = 'amazon-monitor-cases';
/** Written into the Case, which the customer can read: no staff names or emails. */
const SENT_BY = 'an Appeals Doctor admin';

interface Loaded {
	ctx: CaseContext;
	row: {
		id: string; storeId: string; status: string; sfdcCaseId: string | null; sfLastHash: string | null; sfLastSentAt: Date | null; sfSyncOrigin: string | null;
		resolvedAt: Date | null; title: string; issueType: IssueTypeKey;
	};
}

/** Everything needed to write the Case for an issue, from the database only. */
export async function loadIssueForSync(findingId: string, openedBy: string | null, withRecordType = false): Promise<Loaded | null> {
	const [f] = await sql<{
		id: string; store_id: string; issue_type: IssueTypeKey; severity: Severity; confidence: 'high' | 'low'; status: string; title: string;
		evidence: CaseContext['finding']['evidence']; sources: string[]; first_seen_at: Date; last_seen_at: Date; resolved_at: Date | null;
		sfdc_case_id: string | null; sf_last_hash: string | null; sf_last_sent_at: Date | null; sf_sync_origin: string | null;
		store_name: string; seller_id: string | null; marketplaces: string | null; sfdc_store_id: string | null; sfdc_account_id: string | null; sfdc_contact_id: string | null;
	}[]>`
		SELECT f.id, f.store_id, f.issue_type, f.severity, f.confidence, f.status, f.title, f.evidence, f.sources, f.first_seen_at, f.last_seen_at,
		       f.resolved_at, f.sfdc_case_id, f.sf_last_hash, f.sf_last_sent_at, f.sf_sync_origin,
		       s.name AS store_name, COALESCE(s.spapi_connected_seller_id, s.seller_id) AS seller_id, s.marketplaces, s.sfdc_store_id,
		       a.sfdc_account_id, ac.sfdc_contact_id
		FROM spapi_issue_findings f
		JOIN stores s ON s.id = f.store_id
		JOIN accounts a ON a.id = s.account_id
		LEFT JOIN account_contacts ac ON ac.id = s.point_of_contact_id AND ac.account_id = s.account_id
		WHERE f.id = ${findingId}
	`;
	if (!f) return null;
	const [health] = await sql<{ spapi_health: string; spapi_checked_at: Date | null; spn_health: string; account_status: string | null; ahr_score: number | null }[]>`
		SELECT spapi_health, spapi_checked_at, spn_health, account_status, ahr_score FROM store_amazon_health WHERE store_id = ${f.store_id}`;
	const [perf] = await sql<{ data: unknown }[]>`SELECT data FROM spapi_snapshots WHERE store_id = ${f.store_id} AND kind = 'performance' ORDER BY captured_at DESC LIMIT 1`;
	const others = await sql<{ issue_type: IssueTypeKey; title: string; status: string; sfdc_case_id: string | null }[]>`
		SELECT issue_type, title, status, sfdc_case_id FROM spapi_issue_findings
		WHERE store_id = ${f.store_id} AND status <> 'resolved' AND id <> ${f.id} ORDER BY last_seen_at DESC LIMIT 15`;
	const events = await sql<{ event_type: string; occurred_at: Date; reason: { detail?: string } | null }[]>`
		SELECT event_type, occurred_at, reason FROM spapi_issue_events
		WHERE finding_id = ${f.id} AND event_type <> ALL(${[...SF_EVENT_TYPES]}::text[]) ORDER BY occurred_at DESC LIMIT 10`;
	const evidence = f.evidence ?? {};
	const ctx: CaseContext = {
		finding: {
			id: f.id, issueType: f.issue_type, severity: f.severity, confidence: f.confidence, title: f.title,
			firstSeenAt: f.first_seen_at.toISOString(), lastSeenAt: f.last_seen_at.toISOString(), evidence, sources: f.sources as SourceKey[]
		},
		store: {
			id: f.store_id, name: f.store_name, sellerId: f.seller_id, marketplaces: f.marketplaces,
			sfdcStoreId: f.sfdc_store_id ?? '', sfdcAccountId: f.sfdc_account_id ?? '', sfdcContactId: f.sfdc_contact_id
		},
		health: health
			? { spapiHealth: health.spapi_health, spapiCheckedAt: health.spapi_checked_at?.toISOString() ?? null, spnHealth: health.spn_health, accountStatus: health.account_status, ahrScore: health.ahr_score }
			: null,
		performance: (perf?.data as PerformanceSnapshot) ?? null,
		otherFindings: others.map((o) => ({ issueType: o.issue_type, title: o.title, status: o.status, sfdcCaseId: o.sfdc_case_id })),
		recordTypeId: withRecordType ? await getCaseCustomRecordTypeId() : null,
		caseOrigin: ADMIN_SYNC_CASE_ORIGIN,
		openedBy,
		reason: (evidence as { reason?: CaseContext['reason'] }).reason ?? null,
		resolvedAt: f.resolved_at?.toISOString() ?? null,
		reference: referenceFor(f.issue_type, evidence),
		history: events.map((e) => ({ at: e.occurred_at.toISOString(), label: EVENT_LABEL[e.event_type] ?? e.event_type, detail: e.reason?.detail?.slice(0, 140) ?? null }))
	};
	return {
		ctx,
		row: {
			id: f.id, storeId: f.store_id, status: f.status, sfdcCaseId: f.sfdc_case_id, sfLastHash: f.sf_last_hash, sfLastSentAt: f.sf_last_sent_at,
			sfSyncOrigin: f.sf_sync_origin, resolvedAt: f.resolved_at, title: f.title, issueType: f.issue_type
		}
	};
}

export interface SyncPreview {
	blocked: string | null;
	alreadySynced: boolean;
	unlinked: string | null;
	subject: string;
	origin: string;
	priority: string;
	description: string;
}

/** What would be sent, without sending anything. Works while dry run is on. */
export async function previewIssueSync(findingId: string, cfg: MonitorConfig = getMonitorConfig()): Promise<SyncPreview | null> {
	const loaded = await loadIssueForSync(findingId, SENT_BY);
	if (!loaded) return null;
	const payload = buildCasePayload(loaded.ctx);
	payload.Description = buildMonitorBlock(loaded.ctx);
	return {
		blocked: adminSyncBlockedReason(cfg),
		alreadySynced: !!loaded.row.sfdcCaseId,
		unlinked: !loaded.ctx.store.sfdcStoreId || !loaded.ctx.store.sfdcAccountId ? 'This store or its account is not linked to Salesforce.' : null,
		subject: String(payload.Subject),
		origin: ADMIN_SYNC_CASE_ORIGIN,
		priority: String(payload.Priority),
		description: String(payload.Description)
	};
}

async function failSync(findingId: string, storeId: string, actor: string, error: string, operation: string): Promise<SyncResult> {
	const msg = error.slice(0, 500);
	await sql`UPDATE spapi_issue_findings SET case_attempts = case_attempts + 1, last_case_error = ${msg} WHERE id = ${findingId}`;
	await recordIssueEvents([{ findingId, storeId, type: 'sf_error', actor, reason: { rule: operation, detail: msg } }]);
	return { ok: false, error: msg };
}

/** Admin action: create the Salesforce Case for an issue, or link the open one that already exists. */
export async function syncIssueToCase(findingId: string, actor: string, cfg: MonitorConfig = getMonitorConfig()): Promise<SyncResult> {
	const blocked = adminSyncBlockedReason(cfg);
	if (blocked || !canAdminSyncCases(cfg)) return { ok: false, error: blocked ?? 'Case creation is not allowed by the monitor switches.' };
	const loaded = await loadIssueForSync(findingId, SENT_BY, true);
	if (!loaded) return { ok: false, error: 'Issue not found.' };
	const { ctx, row } = loaded;
	if (row.sfdcCaseId) return { ok: false, error: `Already synced (Case ${row.sfdcCaseId}). It is kept current automatically.` };
	if (!['open', 'review'].includes(row.status)) return { ok: false, error: `An issue in status "${row.status}" cannot be synced.` };
	if (!ctx.store.sfdcStoreId || !ctx.store.sfdcAccountId) return { ok: false, error: 'This store or its account is not linked to Salesforce.' };

	// Same lock the scan uses to open Cases, so the two cannot create twins.
	const holder = await acquireLease(LEASE, 120_000);
	if (!holder) return { ok: false, error: 'Another Case write is running. Try again in a minute.' };
	try {
		const label = issueType(row.issueType).label;
		const existing = await findOpenCase(ctx.store.sfdcStoreId, label);
		if (!existing.ok) return failSync(row.id, row.storeId, actor, existing.error, 'find_open_case');
		if (existing.id) {
			await addCaseComment(existing.id, buildLinkedComment(row.issueType, row.title, String(ctx.finding.evidence.summary ?? ''), row.id));
			await sql`UPDATE spapi_issue_findings SET status = 'linked_existing', sfdc_case_id = ${existing.id}, last_case_error = NULL, sf_synced_by = ${actor}, sf_synced_at = now() WHERE id = ${row.id}`;
			await recordIssueEvents([{
				findingId: row.id, storeId: row.storeId, type: 'synced_to_sf', actor, before: { status: row.status }, after: { status: 'linked_existing', caseId: existing.id },
				reason: { rule: 'admin_sync_linked', detail: 'An open Case for this store and issue already existed, so the issue was linked to it. Its description was not changed.' }
			}]);
			return { ok: true, caseId: existing.id, linkedExisting: true };
		}
		const payload = buildCasePayload(ctx);
		payload.Description = buildMonitorBlock(ctx);
		const res = await upsertCase(row.id, payload);
		if (!res.ok) return failSync(row.id, row.storeId, actor, res.error, 'upsert_case');
		await sql`
			UPDATE spapi_issue_findings
			SET status = 'case_created', sfdc_case_id = ${res.id}, case_created_at = now(), last_case_error = NULL, sf_update_error = NULL,
			    sf_sync_origin = 'admin', sf_synced_by = ${actor}, sf_synced_at = now(), sf_last_hash = ${contentHash(ctx)}, sf_last_sent_at = now()
			WHERE id = ${row.id}`;
		await recordIssueEvents([{
			findingId: row.id, storeId: row.storeId, type: 'synced_to_sf', actor, before: { status: row.status }, after: { status: 'case_created', caseId: res.id, origin: ADMIN_SYNC_CASE_ORIGIN },
			reason: { rule: 'admin_sync', detail: 'An admin sent this issue to Salesforce.' }
		}]);
		return { ok: true, caseId: res.id, linkedExisting: false };
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'amazon_monitor.issue_sync', operation: 'sync_issue', severity: 'warn', errorMessage: d.errorMessage, stack: d.stack, context: { findingId } });
		return failSync(row.id, row.storeId, actor, d.errorMessage, 'sync_issue');
	} finally {
		await releaseLease(LEASE, holder).catch(() => {});
	}
}

/**
 * Bring the monitor block of an admin-synced Case up to date. Sends nothing when
 * the content is unchanged and never touches a closed Case or the text people wrote.
 */
export async function refreshSyncedCase(findingId: string, actor = 'scan', cfg: MonitorConfig = getMonitorConfig()): Promise<RefreshOutcome> {
	if (!canUpdateSyncedCases(cfg)) return 'unchanged';
	const loaded = await loadIssueForSync(findingId, SENT_BY);
	if (!loaded?.row.sfdcCaseId || loaded.row.sfSyncOrigin !== 'admin') return 'skipped_no_case';
	const { ctx, row } = loaded;
	const caseId = row.sfdcCaseId as string;
	const hash = contentHash({ ...ctx, resolvedAt: ctx.resolvedAt });
	if (hash === row.sfLastHash) return 'unchanged';
	try {
		const r = await sfdcQuery<{ Description: string | null; IsClosed: boolean }>(`SELECT Description, IsClosed FROM Case WHERE Id = ${soqlString(caseId)} LIMIT 1`);
		const current = r.records[0];
		if (!current) throw new Error(`Case ${caseId} was not found in Salesforce.`);
		if (current.IsClosed) {
			await sql`UPDATE spapi_issue_findings SET sf_last_hash = ${hash}, sf_last_sent_at = now(), sf_update_error = 'Case is closed in Salesforce; not updated.' WHERE id = ${row.id}`;
			await recordIssueEvents([{ findingId: row.id, storeId: row.storeId, type: 'note', actor, reason: { rule: 'case_closed', detail: 'The Salesforce Case is closed, so its description was not updated.' } }]);
			return 'skipped_closed';
		}
		const payload = buildCasePayload(ctx);
		const body: Record<string, unknown> = {
			Description: mergeMonitorBlock(current.Description, buildMonitorBlock(ctx)),
			[SF_CASE_FIELDS.evidence]: payload[SF_CASE_FIELDS.evidence]
		};
		if (payload[SF_CASE_FIELDS.expediteBy]) body[SF_CASE_FIELDS.expediteBy] = payload[SF_CASE_FIELDS.expediteBy];
		await sobjectUpdate('Case', caseId, body);

		// Salesforce notifies on comments, not on edits. New items already get their own comment from the scan.
		const since = row.sfLastSentAt ?? new Date(0);
		const changes = await sql<{ event_type: string; reason: { detail?: string } | null }[]>`
			SELECT event_type, reason FROM spapi_issue_events
			WHERE finding_id = ${row.id} AND occurred_at > ${since} AND event_type IN ('severity_changed', 'escalated', 'updated', 'resolved', 'reopened') ORDER BY occurred_at`;
		if (changes.length) {
			await addCaseComment(caseId, buildUpdateComment(row.issueType, row.title, changes.map((c) => `${EVENT_LABEL[c.event_type] ?? c.event_type}${c.reason?.detail ? `: ${c.reason.detail}` : ''}`)));
		}
		await sql`UPDATE spapi_issue_findings SET sf_last_hash = ${hash}, sf_last_sent_at = now(), sf_update_error = NULL WHERE id = ${row.id}`;
		await recordIssueEvents([{ findingId: row.id, storeId: row.storeId, type: 'sf_update_sent', actor, after: { caseId }, reason: { rule: 'case_refreshed', detail: 'The Amazon section of the Salesforce Case was updated with the latest information.' } }]);
		return 'updated';
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'amazon_monitor.issue_sync', operation: 'refresh_case', severity: 'warn', errorMessage: d.errorMessage, context: { findingId, caseId } });
		await sql`UPDATE spapi_issue_findings SET sf_update_error = ${d.errorMessage.slice(0, 500)} WHERE id = ${row.id}`;
		await recordIssueEvents([{ findingId: row.id, storeId: row.storeId, type: 'sf_error', actor, reason: { rule: 'refresh_case', detail: d.errorMessage.slice(0, 300) } }]);
		return 'error';
	}
}

/** Called by the scan after a store batch: refresh every admin-synced Case that changed. */
export async function refreshSyncedCases(storeIds: string[], limit: number, bump: (key: string, by?: number) => void, cfg: MonitorConfig): Promise<void> {
	if (!canUpdateSyncedCases(cfg) || storeIds.length === 0 || limit <= 0) return;
	const ids = await sql<{ id: string }[]>`
		SELECT id FROM spapi_issue_findings
		WHERE sf_sync_origin = 'admin' AND sfdc_case_id IS NOT NULL AND store_id = ANY(${storeIds}::uuid[])
		  AND (status <> 'resolved' OR sf_last_sent_at IS NULL OR resolved_at > sf_last_sent_at)
		ORDER BY last_seen_at DESC LIMIT ${limit}`;
	for (const { id } of ids) bump(`case_refresh_${await refreshSyncedCase(id, 'scan', cfg)}`);
}

/** Admin action: hide an unsynced issue from the waiting list (or bring it back). */
export async function setIssueSuppressed(findingId: string, actor: string, suppress: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
	const [f] = await sql<{ store_id: string; status: string; sfdc_case_id: string | null }[]>`SELECT store_id, status, sfdc_case_id FROM spapi_issue_findings WHERE id = ${findingId}`;
	if (!f) return { ok: false, error: 'Issue not found.' };
	if (f.sfdc_case_id) return { ok: false, error: 'This issue has a Salesforce Case. Close it there.' };
	const from = suppress ? ['open', 'review'] : ['suppressed'];
	if (!from.includes(f.status)) return { ok: false, error: `An issue in status "${f.status}" cannot be ${suppress ? 'suppressed' : 'restored'}.` };
	const to = suppress ? 'suppressed' : 'review';
	await sql`UPDATE spapi_issue_findings SET status = ${to} WHERE id = ${findingId}`;
	await recordIssueEvents([{
		findingId, storeId: f.store_id, type: suppress ? 'suppressed' : 'note', actor, before: { status: f.status }, after: { status: to },
		reason: { rule: suppress ? 'admin_suppressed' : 'admin_restored', detail: suppress ? 'An admin marked this issue as not needing action.' : 'An admin moved this issue back to review.' }
	}]);
	return { ok: true };
}

