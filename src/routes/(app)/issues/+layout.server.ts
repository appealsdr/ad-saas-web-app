/**
 * Account-wide Cases list — Cases across ALL stores for the signed-in user's
 * account. Lives in the layout so the list stays mounted while the split view
 * changes the selected child route. Deliberately reads neither `url` nor
 * `params`: switching case, view or filter must not refetch it. Refresh it with
 * invalidate('app:issues').
 *
 * Flow:
 *  1. Find the user's account.
 *  2. listAccountCases: every store the account owns, one SOQL
 *     (`WHERE Store__c IN (…)`) for the SF-linked ones, each case joined back to
 *     its store (name + deep link). The Cases export uses the same function.
 *  3. Outstanding steps for the open cases.
 *
 * Never throws for a data failure: the page keeps showing what it already has.
 */
import { redirect } from '@sveltejs/kit';
import type { LayoutServerLoad } from './$types';
import { sql } from '$lib/server/db';
import { getCaseSteps } from '$lib/server/salesforce';
import { logError, describeError } from '$lib/server/error_log';
import { ISSUES_DEPENDENCY } from '$lib/cases/refresh';
import type { IssueRow } from '$lib/cases/case-list';
import { isClosedCase } from '$lib/cases/case-status';
import type { CaseView } from '$lib/cases/case-views';
import { listCaseViews } from '$lib/server/cases/case-views';
import { listAccountCases } from '$lib/server/cases/account-cases';
import { casePriorityOptions } from '$lib/server/salesforce/case-priority';
import { getContactForUser, isAssistantUser } from '$lib/server/assistants/access';

/** Saved views never block the list: on failure the user just sees the standard views. */
async function loadViews(userId: string, accountId: string): Promise<CaseView[]> {
	try {
		return await listCaseViews(accountId, userId);
	} catch (e) {
		const desc = describeError(e);
		await logError({
			source: 'cases.views',
			operation: 'list',
			userId,
			errorMessage: desc.errorMessage,
			stack: desc.stack
		});
		return [];
	}
}

async function loadIssues(userId: string) {
	const [user] = await sql<{ account_id: string | null }[]>`
		SELECT account_id FROM users WHERE id = ${userId} LIMIT 1
	`;
	if (!user?.account_id) {
		return { issues: [] as IssueRow[], storesError: null, storesTotal: 0, views: [] as CaseView[], myContactId: null as string | null, isAssistant: false };
	}
	const viewsPromise = loadViews(userId, user.account_id);
	const [me, isAssistant] = await Promise.all([getContactForUser(userId), isAssistantUser(userId)]);
	const myContactId = me?.contactId ?? null;

	const result = await listAccountCases(user.account_id, userId);
	if (!result.ok) {
		return {
			issues: [] as IssueRow[],
			storesError: result.error,
			storesTotal: result.storesTotal,
			views: await viewsPromise,
			myContactId,
			isAssistant
		};
	}

	const stepsByCase = await getCaseSteps(
		result.issues.filter((c) => !isClosedCase(c)).map((c) => c.Id)
	);
	const issues: IssueRow[] = result.issues.map((c) => ({ ...c, steps: stepsByCase.get(c.Id) }));

	return {
		issues,
		storesError: null,
		storesTotal: result.storesTotal,
		views: await viewsPromise,
		myContactId,
		isAssistant,
		priorityOptions: await casePriorityOptions({ userId, accountId: user.account_id })
	};
}

export const load: LayoutServerLoad = async ({ locals, depends }) => {
	depends(ISSUES_DEPENDENCY);
	if (!locals.user) throw redirect(303, '/login');

	try {
		return await loadIssues(locals.user.id);
	} catch (e) {
		const desc = describeError(e);
		await logError({
			source: 'cases.list',
			operation: 'load',
			userId: locals.user.id,
			errorMessage: desc.errorMessage,
			stack: desc.stack
		});
		return {
			issues: [] as IssueRow[],
			storesError: 'Something went wrong. Please try again.' as string | null,
			storesTotal: 0,
			views: [] as CaseView[],
			myContactId: null as string | null,
			isAssistant: false
		};
	}
};
