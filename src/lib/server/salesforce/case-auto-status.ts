/**
 * "Waiting on Client" → "In Progress - Tech".
 *
 * In the web app the client decides: once they have done AT LEAST ONE of the things below they are offered
 * "Notify technician" (also shown beside the status while the case waits), and only that changes the status.
 *   - replied: the latest case message is the client's;
 *   - uploaded at least one required file of the case;
 *   - provided the onboarding information, when the case asks for it.
 * A case with nothing asked (no message, required file or onboarding) does not block the button either.
 *
 * Channels that cannot show that choice — upload link, API, MCP — change the status automatically after the
 * client's message or file, so there ALL of them are needed: no message from our team unanswered, every
 * required file uploaded and onboarding provided, and there was something to respond to.
 *
 * Both need the case to be "Waiting on Client". If any of that cannot be read, the answer is "not done".
 */
import { sfdcQuery, sobjectUpdate, SalesforceApiError } from './client';
import { logError } from '../error_log';
import { parseOnboardingConfig } from './case-onboarding';
import { isSalesforceId, soqlString } from './soql';

export const WAITING_ON_CLIENT = 'Waiting on Client';
export const IN_PROGRESS_TECH = 'In Progress - Tech';

type Context = { userId?: string; accountId?: string };

interface CaseRow {
	Status: string | null;
	Case_Onboarding__c?: string | null;
	Onboarding_Info_Provided__c?: boolean | null;
}

const isWaiting = (status: string | null) => status?.trim().toLowerCase() === WAITING_ON_CLIENT.toLowerCase();

async function readCase(id: string): Promise<CaseRow | undefined> {
	const read = (fields: string) => sfdcQuery<CaseRow>(`SELECT ${fields} FROM Case WHERE Id = ${id} LIMIT 1`);
	try {
		return (await read('Status, Case_Onboarding__c, Onboarding_Info_Provided__c')).records[0];
	} catch (e) {
		// An org without the onboarding fields asks for no onboarding. Any other failure stops here.
		if (!(e instanceof SalesforceApiError) || e.errorCode !== 'INVALID_FIELD') throw e;
		return (await read('Status')).records[0];
	}
}

async function logFailure(operation: string, caseId: string, context: Context, e: unknown) {
	await logError({
		source: 'salesforce.case_auto_status',
		operation,
		userId: context.userId,
		accountId: context.accountId,
		sfdcObject: 'Case',
		errorCode: e instanceof SalesforceApiError ? e.errorCode : undefined,
		errorMessage: e instanceof Error ? e.message : String(e),
		context: { caseId }
	}).catch(() => {});
}

/** What the client still owes on a waiting case, in their words, and whether they have done any of it. */
async function readProgress(caseId: string) {
	const id = soqlString(caseId);
	const row = await readCase(id);
	const status = row?.Status ?? null;
	if (!row || !isWaiting(status)) return { status, waiting: false as const };

	const asksOnboarding = parseOnboardingConfig(row.Case_Onboarding__c).length > 0;
	const files = await sfdcQuery<{ File_Uploaded__c: boolean | null; Last_Version__c: string | null }>(
		`SELECT File_Uploaded__c, Last_Version__c FROM Required_File__c WHERE Case__c = ${id} LIMIT 200`
	);
	const missing = files.records.filter((f) => !f.File_Uploaded__c && !f.Last_Version__c).length;
	const [latest] = (
		await sfdcQuery<{ Sender_Type__c: string | null }>(
			`SELECT Sender_Type__c FROM Case_Message__c WHERE Case__c = ${id} ORDER BY CreatedDate DESC LIMIT 1`
		)
	).records;

	const todo: string[] = [];
	if (latest && latest.Sender_Type__c?.toLowerCase() !== 'external') todo.push("Reply to our team's latest message");
	if (missing) todo.push(missing === 1 ? 'Upload 1 requested document' : `Upload ${missing} requested documents`);
	if (asksOnboarding && !row.Onboarding_Info_Provided__c) todo.push('Provide the onboarding information');

	/** Whether there was ever something to respond to. */
	const asked = !!latest || files.records.length > 0 || asksOnboarding;
	const replied = latest?.Sender_Type__c?.toLowerCase() === 'external';
	const uploaded = files.records.length > missing;
	const informed = asksOnboarding && !!row.Onboarding_Info_Provided__c;
	return { status, waiting: true as const, todo, asked, anyDone: replied || uploaded || informed };
}

/** What stops "Notify technician": nothing once any one item is done (or nothing was asked). */
const blockers = (p: { todo: string[]; anyDone: boolean }) => (p.anyDone ? [] : p.todo);

async function everythingAskedIsDone(caseId: string): Promise<boolean> {
	const progress = await readProgress(caseId);
	return progress.waiting && progress.asked && progress.todo.length === 0;
}

/**
 * What still blocks "Notify technician": empty when nothing does (or the case is not waiting), null when it
 * cannot be checked. Never throws.
 */
export async function getClientTodo(caseId: string, context: Context = {}): Promise<string[] | null> {
	if (!isSalesforceId(caseId)) return null;
	try {
		const progress = await readProgress(caseId);
		return progress.waiting ? blockers(progress) : [];
	} catch (e) {
		await logFailure('todo', caseId, context, e);
		return null;
	}
}

/** Whether to offer "Notify technician" after a client action. Never throws. */
export async function isCaseReadyForTechnician(caseId: string, context: Context = {}): Promise<boolean> {
	if (!isSalesforceId(caseId)) return false;
	try {
		const progress = await readProgress(caseId);
		return progress.waiting && progress.anyDone;
	} catch (e) {
		await logFailure('check', caseId, context, e);
		return false;
	}
}

/** Whether the case was moved. Never throws: the client's own action has already succeeded. */
export async function advanceCaseWhenClientDone(caseId: string, context: Context = {}): Promise<boolean> {
	if (!isSalesforceId(caseId)) return false;
	try {
		if (!(await everythingAskedIsDone(caseId))) return false;
		await sobjectUpdate('Case', caseId, { Status: IN_PROGRESS_TECH });
		return true;
	} catch (e) {
		await logFailure('advance', caseId, context, e);
		return false;
	}
}

export type NotifyResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * The client's "Notify technician". Allowed on a case waiting on them once they have done any one thing asked.
 * The caller must already have checked that the case is the client's own.
 */
export async function notifyTechnician(caseId: string, context: Context = {}): Promise<NotifyResult> {
	if (!isSalesforceId(caseId)) return { ok: false, status: 404, error: 'Case not found.' };
	try {
		const progress = await readProgress(caseId);
		// A second click, or a colleague got there first.
		if (progress.status === IN_PROGRESS_TECH) return { ok: true };
		if (!progress.waiting) return { ok: false, status: 409, error: 'This case is no longer waiting on you.' };
		const open = blockers(progress);
		if (open.length) {
			return { ok: false, status: 409, error: `Please do at least one of these first: ${open.join('; ')}.` };
		}
		await sobjectUpdate('Case', caseId, { Status: IN_PROGRESS_TECH });
		return { ok: true };
	} catch (e) {
		await logFailure('notify', caseId, context, e);
		return { ok: false, status: 502, error: 'Could not notify the technician. Please try again.' };
	}
}
