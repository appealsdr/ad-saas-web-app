/**
 * Reads the Salesforce Case of each synced issue back (read only) so the admin
 * pages show what technicians did with it: its Status, owner, whether it is
 * closed and when. A Case closed while Amazon still reports the issue is
 * flagged, and every change is written to the issue's history.
 *
 * One query per batch of Cases. Best-effort: a failure is recorded on the
 * issue and never stops a scan. Nothing here writes to Salesforce.
 */
import { sql } from '../db';
import { sfdcQuery } from '../salesforce/client';
import { soqlString } from '../salesforce/soql';
import { describeError, logError } from '../error_log';
import type { MonitorConfig } from './config';
import { recordIssueEvents, type IssueEventInput } from './issue-events';

export interface CaseStatus {
	status: string | null;
	closed: boolean;
	closedAt: string | null;
	owner: string | null;
	modifiedAt: string | null;
}

interface SfCaseRow {
	Id: string; Status?: string | null; IsClosed?: boolean | null; ClosedDate?: string | null; LastModifiedDate?: string | null; Owner?: { Name?: string | null } | null;
}

const BATCH = 100;

/** Reading is harmless, so it only needs the monitor on and its own switch (default on). */
export function canReadCaseStatus(cfg: MonitorConfig): boolean {
	return cfg.enabled && cfg.syncCaseStatus;
}

export function parseCaseStatus(r: SfCaseRow): CaseStatus {
	const date = (v: unknown) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);
	return {
		status: typeof r.Status === 'string' && r.Status ? r.Status : null,
		closed: r.IsClosed === true,
		closedAt: r.IsClosed === true ? date(r.ClosedDate) : null,
		owner: typeof r.Owner?.Name === 'string' && r.Owner.Name ? r.Owner.Name : null,
		modifiedAt: date(r.LastModifiedDate)
	};
}

export interface PreviousCaseStatus { status: string | null; closed: boolean | null; owner: string | null }

/**
 * What changed since the last read, in words an admin can read. The first read
 * is only a baseline (no event) unless the Case is already closed.
 */
export function describeCaseChange(prev: PreviousCaseStatus, next: CaseStatus, issueActive: boolean): { rule: string; detail: string }[] {
	const out: { rule: string; detail: string }[] = [];
	const first = prev.closed === null && prev.status === null;
	if (first) {
		if (next.closed) out.push({ rule: 'case_closed', detail: `The Salesforce Case is closed${next.status ? ` (${next.status})` : ''}.` });
		return out.concat(next.closed && issueActive ? [closedButActive()] : []);
	}
	if (prev.closed === false && next.closed) {
		out.push({ rule: 'case_closed', detail: `A technician closed the Salesforce Case${next.status ? ` (${next.status})` : ''}.` });
		if (issueActive) out.push(closedButActive());
	} else if (prev.closed === true && !next.closed) {
		out.push({ rule: 'case_reopened', detail: `The Salesforce Case was reopened${next.status ? ` (${next.status})` : ''}.` });
	} else if (prev.status !== next.status) {
		out.push({ rule: 'case_status_changed', detail: `Case status changed from ${prev.status ?? 'unknown'} to ${next.status ?? 'unknown'}.` });
	}
	if (prev.owner !== null && prev.owner !== next.owner && next.owner) {
		out.push({ rule: 'case_owner_changed', detail: `Case owner is now ${next.owner}.` });
	}
	return out;
}
const closedButActive = () => ({ rule: 'case_closed_issue_active', detail: 'The Case was closed while Amazon still reports this issue. Check whether it needs a new Case.' });

/**
 * Reads the Cases that are due (never checked, or checked more than `maxAgeMinutes` ago) and stores the answer.
 * `onlyIds` limits it to given issues (the admin Refresh button); `storeIds` limits it to the stores a scan just handled.
 */
export async function refreshCaseStatuses(
	args: { storeIds?: string[]; onlyIds?: string[]; limit: number; maxAgeMinutes?: number; actor?: string },
	bump: (key: string, by?: number) => void = () => {}
): Promise<{ read: number; changed: number; errors: number }> {
	const result = { read: 0, changed: 0, errors: 0 };
	if (args.limit <= 0) return result;
	const maxAge = args.maxAgeMinutes ?? 30;
	const rows = await sql<{ id: string; store_id: string; sfdc_case_id: string; status: string; sf_case_status: string | null; sf_case_closed: boolean | null; sf_case_owner: string | null }[]>`
		SELECT id, store_id, sfdc_case_id, status, sf_case_status, sf_case_closed, sf_case_owner FROM spapi_issue_findings
		WHERE sfdc_case_id IS NOT NULL
		  ${args.onlyIds ? sql`AND id = ANY(${args.onlyIds}::uuid[])` : sql`AND NOT (status = 'resolved' AND sf_case_closed IS TRUE)
		  AND (sf_status_checked_at IS NULL OR sf_status_checked_at < now() - make_interval(mins => ${maxAge}))`}
		  ${args.storeIds ? sql`AND store_id = ANY(${args.storeIds}::uuid[])` : sql``}
		ORDER BY sf_status_checked_at NULLS FIRST LIMIT ${args.limit}`;
	for (let i = 0; i < rows.length; i += BATCH) {
		const chunk = rows.slice(i, i + BATCH);
		try {
			const ids = [...new Set(chunk.map((r) => r.sfdc_case_id))];
			const res = await sfdcQuery<SfCaseRow>(`SELECT Id, Status, IsClosed, ClosedDate, LastModifiedDate, Owner.Name FROM Case WHERE Id IN (${ids.map(soqlString).join(',')})`, { paginate: true });
			const byId = new Map(res.records.map((r) => [r.Id, r]));
			for (const row of chunk) {
				const found = byId.get(row.sfdc_case_id) ?? [...byId.values()].find((r) => r.Id.slice(0, 15) === row.sfdc_case_id.slice(0, 15));
				result.read++;
				if (!found) {
					const msg = 'The Salesforce Case was not found (deleted or merged).';
					const had = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM spapi_issue_findings WHERE id = ${row.id} AND sf_status_error = ${msg}`;
					await sql`UPDATE spapi_issue_findings SET sf_status_checked_at = now(), sf_status_error = ${msg} WHERE id = ${row.id}`;
					if (!had[0]?.n) await recordIssueEvents([{ findingId: row.id, storeId: row.store_id, type: 'note', actor: args.actor ?? 'scan', reason: { rule: 'case_not_found', detail: msg } }]);
					result.errors++;
					continue;
				}
				const next = parseCaseStatus(found);
				const events = describeCaseChange({ status: row.sf_case_status, closed: row.sf_case_closed, owner: row.sf_case_owner }, next, row.status !== 'resolved');
				await sql`
					UPDATE spapi_issue_findings SET sf_case_status = ${next.status}, sf_case_closed = ${next.closed}, sf_case_closed_at = ${next.closedAt},
					       sf_case_owner = ${next.owner}, sf_case_modified_at = ${next.modifiedAt}, sf_status_checked_at = now(), sf_status_error = NULL
					WHERE id = ${row.id}`;
				if (events.length) {
					result.changed++;
					const inputs: IssueEventInput[] = events.map((e) => ({
						findingId: row.id, storeId: row.store_id, type: 'note', actor: args.actor ?? 'scan',
						before: { status: row.sf_case_status, closed: row.sf_case_closed, owner: row.sf_case_owner }, after: { status: next.status, closed: next.closed, owner: next.owner },
						reason: e, sourceRef: { sources: ['SALESFORCE_CASE'], operations: ['Case query'], caseId: row.sfdc_case_id }
					}));
					await recordIssueEvents(inputs);
				}
			}
		} catch (e) {
			const d = describeError(e);
			result.errors += chunk.length;
			bump('case_status_errors', chunk.length);
			await logError({ source: 'amazon_monitor.case_status', operation: 'read_case_status', severity: 'warn', errorMessage: d.errorMessage, context: { cases: chunk.length } });
			await sql`UPDATE spapi_issue_findings SET sf_status_error = ${d.errorMessage.slice(0, 300)} WHERE id = ANY(${chunk.map((r) => r.id)}::uuid[])`;
		}
	}
	bump('case_status_read', result.read);
	if (result.changed) bump('case_status_changed', result.changed);
	return result;
}
