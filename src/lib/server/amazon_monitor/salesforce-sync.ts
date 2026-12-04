/**
 * Salesforce writes for the monitor. Every function is best-effort: returns
 * { ok } and logs, never throws into the job. Callers gate them on
 * canWriteSalesforce / canCreateCases (config.ts).
 *
 * Idempotency:
 *   - Amazon_Connection_Event__c is UPSERTED by External_Id__c = our event id.
 *   - Case is UPSERTED by Amazon_Finding_Id__c = our finding id. If the job
 *     dies after Salesforce created the case but before we stored its id, the
 *     next run's upsert UPDATES that same case — it can never create a twin.
 */
import { sfdcQuery, sobjectCreate, sobjectUpdate, sobjectUpsert, SalesforceApiError } from '../salesforce/client';
import { logError } from '../error_log';
import { redactString } from '../admin/redact';
import { SF_CASE_FIELDS, SF_CONNECTION_EVENT, SF_STORE_FIELDS } from './sf-schema';
import { SF_EVENT_LABEL, SF_SPAPI_STATUS_LABEL, SF_SPN_STATUS_LABEL, type ConnectionEventName, type SpapiHealth, type SpnHealth } from './connection-health';

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

function soql(v: string): string {
	return v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function fail(operation: string, e: unknown, context: Record<string, unknown>): Promise<{ ok: false; error: string }> {
	const error = e instanceof Error ? e.message : String(e);
	await logError({
		source: 'amazon_monitor.salesforce', operation, severity: 'warn',
		errorCode: e instanceof SalesforceApiError ? e.errorCode ?? String(e.status) : undefined,
		errorMessage: error, context
	});
	return { ok: false, error };
}

const ACCOUNT_STATUS_LABEL: Record<string, string> = { NORMAL: 'Normal', AT_RISK: 'At Risk', DEACTIVATED: 'Deactivated' };

export interface StoreStatusSync {
	spapiHealth: SpapiHealth;
	spapiConnectedAt: Date | null;
	spapiCheckedAt: Date | null;
	spapiHealthyAt: Date | null;
	spapiError: string | null;
	renewalDueAt: Date | null;
	spnHealth: SpnHealth;
	spnSubscriptions: { type: string; status: string }[];
	spnLastNotificationAt: Date | null;
	accountStatus: string | null;
	ahrScore: number | null;
	lastScanAt: Date | null;
}

export async function syncStoreStatus(sfdcStoreId: string, s: StoreStatusSync): Promise<Result> {
	const f = SF_STORE_FIELDS;
	const payload: Record<string, unknown> = {
		[f.spapiStatus]: SF_SPAPI_STATUS_LABEL[s.spapiHealth],
		[f.spapiConnectedAt]: s.spapiConnectedAt?.toISOString() ?? null,
		[f.spapiLastCheck]: s.spapiCheckedAt?.toISOString() ?? null,
		[f.spapiLastHealthy]: s.spapiHealthyAt?.toISOString() ?? null,
		[f.spapiLastError]: s.spapiError ? redactString(s.spapiError).slice(0, 255) : null,
		[f.spapiRenewalDue]: s.renewalDueAt ? s.renewalDueAt.toISOString().slice(0, 10) : null,
		[f.spnStatus]: SF_SPN_STATUS_LABEL[s.spnHealth],
		[f.spnSubscriptions]: s.spnSubscriptions.map((x) => `${x.type}: ${x.status}`).join('; ') || null,
		[f.spnLastNotification]: s.spnLastNotificationAt?.toISOString() ?? null,
		[f.accountHealthStatus]: s.accountStatus ? ACCOUNT_STATUS_LABEL[s.accountStatus] ?? null : null,
		[f.accountHealthRating]: s.ahrScore,
		[f.lastScan]: s.lastScanAt?.toISOString() ?? null
	};
	try {
		await sobjectUpdate('Store__c', sfdcStoreId, payload);
		return { ok: true };
	} catch (e) {
		return fail('sync_store_status', e, { sfdcStoreId });
	}
}

export async function upsertConnectionEvent(ev: {
	id: string;
	sfdcStoreId: string;
	sfdcAccountId: string | null;
	channel: 'spapi' | 'spn';
	event: ConnectionEventName;
	previousStatus: string | null;
	newStatus: string;
	detail: string | null;
	occurredAt: Date;
}): Promise<Result<{ id: string | null }>> {
	const f = SF_CONNECTION_EVENT;
	const body: Record<string, unknown> = {
		[f.store]: ev.sfdcStoreId,
		[f.channel]: ev.channel === 'spapi' ? 'SP-API' : 'SPN',
		[f.event]: SF_EVENT_LABEL[ev.event],
		[f.previousStatus]: ev.previousStatus,
		[f.newStatus]: ev.newStatus,
		[f.detail]: ev.detail ? redactString(ev.detail).slice(0, 32_000) : null,
		[f.occurredAt]: ev.occurredAt.toISOString()
	};
	if (ev.sfdcAccountId) body[f.account] = ev.sfdcAccountId;
	try {
		const res = await sobjectUpsert(f.object, f.externalId, ev.id, body);
		return { ok: true, id: res?.id ?? null };
	} catch (e) {
		return fail('upsert_connection_event', e, { eventId: ev.id });
	}
}

/** An open case for the same store + issue (opened by a person or an earlier finding). */
export async function findOpenCase(sfdcStoreId: string, issueLabel: string): Promise<Result<{ id: string | null }>> {
	try {
		const r = await sfdcQuery<{ Id: string }>(
			`SELECT Id FROM Case WHERE ${SF_CASE_FIELDS.store} = '${soql(sfdcStoreId)}' AND IsClosed = false AND (${SF_CASE_FIELDS.issueType} = '${soql(issueLabel)}' OR Subject LIKE '${soql(issueLabel)}%') ORDER BY CreatedDate DESC LIMIT 1`
		);
		return { ok: true, id: r.records[0]?.Id ?? null };
	} catch (e) {
		return fail('find_open_case', e, { sfdcStoreId, issueLabel });
	}
}

export async function upsertCase(findingId: string, payload: Record<string, unknown>): Promise<Result<{ id: string }>> {
	try {
		const res = await sobjectUpsert('Case', SF_CASE_FIELDS.findingId, findingId, payload);
		if (res?.id) return { ok: true, id: res.id };
		// 204 = an existing case with this finding id was updated; look its id up.
		const r = await sfdcQuery<{ Id: string }>(`SELECT Id FROM Case WHERE ${SF_CASE_FIELDS.findingId} = '${soql(findingId)}' LIMIT 1`);
		const id = r.records[0]?.Id;
		return id ? { ok: true, id } : { ok: false, error: 'Case upsert returned no id and lookup found none.' };
	} catch (e) {
		return fail('upsert_case', e, { findingId });
	}
}

export async function addCaseComment(caseId: string, body: string): Promise<Result> {
	try {
		const res = await sobjectCreate('CaseComment', { ParentId: caseId, CommentBody: body, IsPublished: false });
		return res.success ? { ok: true } : { ok: false, error: JSON.stringify(res.errors) };
	} catch (e) {
		return fail('add_case_comment', e, { caseId });
	}
}

/** Which of these cases are closed (to start a fresh case for new event items). */
export async function closedCaseIds(caseIds: string[]): Promise<Result<{ closed: Set<string> }>> {
	if (caseIds.length === 0) return { ok: true, closed: new Set() };
	try {
		const list = caseIds.map((id) => `'${soql(id)}'`).join(',');
		const r = await sfdcQuery<{ Id: string; IsClosed: boolean }>(`SELECT Id, IsClosed FROM Case WHERE Id IN (${list})`);
		return { ok: true, closed: new Set(r.records.filter((c) => c.IsClosed).map((c) => c.Id)) };
	} catch (e) {
		return fail('closed_case_ids', e, { count: caseIds.length });
	}
}
