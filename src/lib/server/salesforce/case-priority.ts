/** Case.Priority as the client sets it. The choices come from the org's picklist. */
import { sobjectUpdate, sfdcQuery, SalesforceApiError } from './client';
import { describeCaseFields } from './case-onboarding';
import { logError } from '../error_log';
import { isSalesforceId, soqlString } from './soql';

type Context = { userId?: string; accountId?: string };

async function logFailure(operation: string, context: Context, e: unknown) {
	await logError({
		source: 'salesforce.case_priority',
		operation,
		userId: context.userId,
		accountId: context.accountId,
		sfdcObject: 'Case',
		errorCode: e instanceof SalesforceApiError ? e.errorCode : undefined,
		errorMessage: e instanceof Error ? e.message : String(e)
	}).catch(() => {});
}

/** Active Priority values; empty when they can't be read or the field can't be changed. Never throws. */
export async function casePriorityOptions(context: Context = {}): Promise<string[]> {
	try {
		const field = (await describeCaseFields()).get('Priority');
		if (!field || field.updateable === false) return [];
		return (field.picklistValues ?? []).filter((v) => v.active !== false).map((v) => v.value);
	} catch (e) {
		await logFailure('options', context, e);
		return [];
	}
}

/** The caller must already have checked that the case is the client's own. */
export async function setCasePriority(
	caseId: string,
	priority: string,
	context: Context = {}
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
	if (!isSalesforceId(caseId)) return { ok: false, status: 404, error: 'Case not found.' };
	if (!(await casePriorityOptions(context)).includes(priority)) {
		return { ok: false, status: 400, error: 'Choose a priority from the list.' };
	}
	try {
		const [row] = (await sfdcQuery<{ IsClosed: boolean }>(`SELECT IsClosed FROM Case WHERE Id = ${soqlString(caseId)} LIMIT 1`)).records;
		if (!row) return { ok: false, status: 404, error: 'Case not found.' };
		if (row.IsClosed) return { ok: false, status: 409, error: 'This case is closed.' };
		await sobjectUpdate('Case', caseId, { Priority: priority });
		return { ok: true };
	} catch (e) {
		await logFailure('set', context, e);
		return { ok: false, status: 502, error: 'Could not change the priority. Please try again.' };
	}
}
