/**
 * A cheap fingerprint of everything on a case page that can change underneath the
 * user: the Case itself (status, onboarding, revenue), its App Messages and its
 * Required_File__c slots. The open case page polls it and reloads only when it differs.
 */
import { sfdcQuery, SalesforceApiError } from './client';
import { APP_MESSAGE_OBJECT, contextLookupField } from './app-messages';
import { logError } from '../error_log';
import { isSalesforceId, soqlString } from './soql';

export type CaseVersionResult =
	| { ok: true; sfdcStoreId: string | null; version: string }
	| { ok: false; notFound?: boolean };

interface Rollup {
	total: number;
	latest: string | null;
}

/** Count catches deletions; the latest modification catches additions and edits. */
async function rollup(object: string, lookup: string, caseId: string): Promise<string> {
	const res = await sfdcQuery<Rollup>(
		`SELECT COUNT(Id) total, MAX(LastModifiedDate) latest FROM ${object} WHERE ${lookup} = ${soqlString(caseId)}`
	);
	const row = res.records[0];
	return `${row?.total ?? 0}@${row?.latest ?? ''}`;
}

export async function fetchCaseVersion(
	caseId: string,
	context: { userId?: string; accountId?: string } = {}
): Promise<CaseVersionResult> {
	if (!isSalesforceId(caseId)) return { ok: false, notFound: true };
	try {
		const [head, messages, files] = await Promise.all([
			sfdcQuery<{ Store__c: string | null; LastModifiedDate: string }>(
				`SELECT Store__c, LastModifiedDate FROM Case WHERE Id = ${soqlString(caseId)} LIMIT 1`
			),
			rollup(APP_MESSAGE_OBJECT, contextLookupField('Case'), caseId),
			rollup('Required_File__c', 'Case__c', caseId)
		]);
		const row = head.records[0];
		if (!row) return { ok: false, notFound: true };
		return {
			ok: true,
			sfdcStoreId: row.Store__c,
			version: [row.LastModifiedDate, messages, files].join('|')
		};
	} catch (e) {
		await logError({
			source: 'salesforce.case_version',
			operation: 'fetch',
			severity: 'warn',
			userId: context.userId,
			accountId: context.accountId,
			sfdcObject: 'Case',
			errorCode: e instanceof SalesforceApiError ? e.errorCode : undefined,
			errorMessage: e instanceof Error ? e.message : String(e),
			context: { caseId }
		});
		return { ok: false };
	}
}
