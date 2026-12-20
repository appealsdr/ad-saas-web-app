/**
 * Per-issue history. spapi_issue_findings holds the latest state of an issue;
 * spapi_issue_events holds every change to it (append-only), with the reason it
 * happened and where the data came from. Admin-only — nothing here is shown to
 * customers or written to Salesforce.
 *
 * The diff function is pure; recordIssueEvents is best-effort (a history
 * failure is logged and never stops a scan).
 */
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import type { DetectedFinding } from './detectors';
import type { FindingStatus } from './findings';
import type { Severity } from './catalog';

export type IssueEventType =
	| 'detected' | 'updated' | 'severity_changed' | 'escalated' | 'evidence_added' | 'resolved' | 'reopened'
	| 'suppressed' | 'synced_to_sf' | 'sf_update_sent' | 'sf_error' | 'enriched' | 'note';

/** Why something happened: the rule that fired and the numbers behind it. */
export interface IssueReason {
	/** Short stable rule id, e.g. "odr_above_target". */
	rule: string;
	/** One sentence a person can read. */
	detail: string;
	observed?: unknown;
	threshold?: unknown;
}

export interface IssueEventInput {
	findingId: string;
	storeId: string;
	type: IssueEventType;
	actor: string;
	before?: Record<string, unknown> | null;
	after?: Record<string, unknown> | null;
	reason?: IssueReason | null;
	sourceRef?: Record<string, unknown> | null;
}

export interface ExistingIssueState {
	severity: Severity;
	status: FindingStatus;
	summary: string | null;
}

export interface MergedIssueState {
	severity: Severity;
	status: FindingStatus;
	summary: string;
	newItemCount: number;
	escalated: boolean;
}

export interface IssueEventDraft {
	type: IssueEventType;
	before: Record<string, unknown> | null;
	after: Record<string, unknown> | null;
}

/**
 * What changed on an existing issue at this sighting. Returns nothing when
 * nothing changed, so an hourly re-sighting does not fill the history.
 */
export function diffIssue(existing: ExistingIssueState, merged: MergedIssueState): IssueEventDraft[] {
	const out: IssueEventDraft[] = [];
	if (existing.severity !== merged.severity) {
		out.push({ type: 'severity_changed', before: { severity: existing.severity }, after: { severity: merged.severity } });
	}
	if (merged.escalated || existing.status !== merged.status) {
		out.push({ type: 'escalated', before: { status: existing.status }, after: { status: merged.status } });
	}
	if (merged.newItemCount > 0) {
		out.push({ type: 'evidence_added', before: null, after: { newItems: merged.newItemCount } });
	}
	const summaryChanged = (existing.summary ?? '') !== merged.summary;
	// A summary-only change is worth one event, unless a more specific one already says why.
	if (summaryChanged && out.length === 0) {
		out.push({ type: 'updated', before: { summary: existing.summary }, after: { summary: merged.summary } });
	}
	return out;
}

/** The reason stored with the first detection and with each update of a finding. */
export function reasonOf(f: Pick<DetectedFinding, 'reason'>): IssueReason {
	return f.reason;
}

export function sourceRefOf(f: Pick<DetectedFinding, 'sources'>, runId: string | null | undefined): Record<string, unknown> {
	return { sources: f.sources, ...(runId ? { jobRunId: runId } : {}) };
}

function clip(v: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
	if (!v) return null;
	const json = JSON.stringify(v);
	return json.length > 8000 ? { truncated: true, text: json.slice(0, 8000) } : v;
}

export async function recordIssueEvents(events: IssueEventInput[]): Promise<void> {
	for (const e of events) {
		try {
			await sql`
				INSERT INTO spapi_issue_events (finding_id, store_id, event_type, actor, before, after, reason, source_ref)
				VALUES (${e.findingId}, ${e.storeId}, ${e.type}, ${e.actor.slice(0, 120)},
				        ${e.before ? sql.json(clip(e.before) as Parameters<typeof sql.json>[0]) : null},
				        ${e.after ? sql.json(clip(e.after) as Parameters<typeof sql.json>[0]) : null},
				        ${e.reason ? sql.json(e.reason as unknown as Parameters<typeof sql.json>[0]) : null},
				        ${e.sourceRef ? sql.json(clip(e.sourceRef) as Parameters<typeof sql.json>[0]) : null})
			`;
		} catch (err) {
			await logError({ source: 'amazon_monitor.issue_events', operation: 'record', severity: 'warn', errorMessage: describeError(err).errorMessage, context: { findingId: e.findingId, type: e.type } });
		}
	}
}
