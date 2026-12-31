/**
 * The signed-in account's Cases, across all its stores. Used by the Cases list and the
 * Cases export, so both apply the same tenant rule.
 *
 * Tenant rule: Salesforce is asked only for Cases whose Store__c belongs to the user's own
 * Salesforce account (accounts.sfdc_account_id, from the server — never from the request).
 * Without a linked Salesforce account it falls back to the account's linked stores.
 */
import { sql } from '$lib/server/db';
import { listCasesForAccount, listCasesForStores } from '$lib/server/salesforce';
import { isSalesforceId } from '$lib/server/salesforce/soql';
import type { IssueRow } from '$lib/cases/case-list';
import { caseIdsAssignedToUser, getCaseAssignees, isAssistantUser } from '$lib/server/assistants/access';

interface StoreRow {
	id: string;
	name: string;
	sfdc_store_id: string | null;
	marketplaces?: string | null;
}

export type AccountCases =
	| { ok: true; issues: IssueRow[]; storesTotal: number }
	| { ok: false; error: string; storesTotal: number };

/** Cases without their outstanding steps (the list adds those for open cases). */
export async function listAccountCases(accountId: string, userId: string): Promise<AccountCases> {
	const assistant = await isAssistantUser(userId);
	// An assistant sees only the stores they are attached to (and, below, only their own cases).
	const stores = assistant
		? await sql<StoreRow[]>`
			SELECT s.id, s.name, s.sfdc_store_id, s.marketplaces
			FROM stores s
			JOIN store_assistants sa ON sa.store_id = s.id
			JOIN account_contacts ac ON ac.id = sa.contact_id AND ac.user_id = ${userId}
			WHERE s.account_id = ${accountId}
			ORDER BY s.id
		`
		: await sql<StoreRow[]>`
			SELECT id, name, sfdc_store_id, marketplaces
			FROM stores WHERE account_id = ${accountId}
			ORDER BY id
		`;
	const linkedStores = stores.filter((s) => s.sfdc_store_id);

	// Map sfdc_store_id → { localId, name } for joining cases back.
	const storeBySfdcId = new Map<string, { localId: string; name: string; marketplaces: string | null }>();
	for (const s of linkedStores) {
		storeBySfdcId.set(s.sfdc_store_id as string, { localId: s.id, name: s.name, marketplaces: s.marketplaces ?? null });
	}

	const [acct] = await sql<{ sfdc_account_id: string | null }[]>`
		SELECT sfdc_account_id FROM accounts WHERE id = ${accountId} LIMIT 1
	`;
	const sfdcAccountId = isSalesforceId(acct?.sfdc_account_id) ? acct.sfdc_account_id : null;

	// One query by account (no Id list, no store limit); the store list is only the fallback.
	const ctx = { userId, accountId };
	const result = sfdcAccountId && !assistant
		? await listCasesForAccount(sfdcAccountId, ctx)
		: await listCasesForStores(
				linkedStores.map((s) => s.sfdc_store_id as string),
				ctx
			);
	if (!result.ok) return { ok: false, error: result.error, storesTotal: stores.length };

	let rows = result.cases;
	if (assistant) {
		const mine = await caseIdsAssignedToUser(userId, rows.map((c) => c.Id));
		rows = rows.filter((c) => mine.has(c.Id));
	}
	const assignees = await getCaseAssignees(
		rows.map((c) => ({ caseId: c.Id, storeId: (c.sfdcStoreId && storeBySfdcId.get(c.sfdcStoreId)?.localId) || null }))
	);
	const issues: IssueRow[] = rows.map((c) => {
		const local = c.sfdcStoreId ? storeBySfdcId.get(c.sfdcStoreId) ?? null : null;
		const a = assignees.get(c.Id);
		return {
			...c,
			localStoreId: local?.localId ?? null,
			storeName: local?.name ?? null,
			storeMarketplaces: local?.marketplaces ?? null,
			assigneeContactId: a?.contactId ?? null,
			assigneeUserId: a?.userId ?? null,
			assigneeName: a?.name ?? null
		};
	});
	return { ok: true, issues, storesTotal: stores.length };
}
