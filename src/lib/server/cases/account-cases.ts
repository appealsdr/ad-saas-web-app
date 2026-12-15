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

interface StoreRow {
	id: string;
	name: string;
	sfdc_store_id: string | null;
}

export type AccountCases =
	| { ok: true; issues: IssueRow[]; storesTotal: number }
	| { ok: false; error: string; storesTotal: number };

/** Cases without their outstanding steps (the list adds those for open cases). */
export async function listAccountCases(accountId: string, userId: string): Promise<AccountCases> {
	const stores = await sql<StoreRow[]>`
		SELECT id, name, sfdc_store_id
		FROM stores WHERE account_id = ${accountId}
		ORDER BY id
	`;
	const linkedStores = stores.filter((s) => s.sfdc_store_id);

	// Map sfdc_store_id → { localId, name } for joining cases back.
	const storeBySfdcId = new Map<string, { localId: string; name: string }>();
	for (const s of linkedStores) {
		storeBySfdcId.set(s.sfdc_store_id as string, { localId: s.id, name: s.name });
	}

	const [acct] = await sql<{ sfdc_account_id: string | null }[]>`
		SELECT sfdc_account_id FROM accounts WHERE id = ${accountId} LIMIT 1
	`;
	const sfdcAccountId = isSalesforceId(acct?.sfdc_account_id) ? acct.sfdc_account_id : null;

	// One query by account (no Id list, no store limit); the store list is only the fallback.
	const ctx = { userId, accountId };
	const result = sfdcAccountId
		? await listCasesForAccount(sfdcAccountId, ctx)
		: await listCasesForStores(
				linkedStores.map((s) => s.sfdc_store_id as string),
				ctx
			);
	if (!result.ok) return { ok: false, error: result.error, storesTotal: stores.length };

	const issues: IssueRow[] = result.cases.map((c) => {
		const local = c.sfdcStoreId ? storeBySfdcId.get(c.sfdcStoreId) ?? null : null;
		return { ...c, localStoreId: local?.localId ?? null, storeName: local?.name ?? null };
	});
	return { ok: true, issues, storesTotal: stores.length };
}
