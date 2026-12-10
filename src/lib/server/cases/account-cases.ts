/**
 * The signed-in account's Cases, across all its stores. Used by the Cases list and the
 * Cases export, so both apply the same tenant rule.
 *
 * Tenant rule: only stores whose account_id is the user's account are queried, and
 * Salesforce is asked only for Cases whose Store__c is one of those stores.
 */
import { sql } from '$lib/server/db';
import { listCasesForStores } from '$lib/server/salesforce';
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

	const result = await listCasesForStores(
		linkedStores.map((s) => s.sfdc_store_id as string),
		{ userId, accountId }
	);
	if (!result.ok) return { ok: false, error: result.error, storesTotal: stores.length };

	const issues: IssueRow[] = result.cases.map((c) => {
		const local = c.sfdcStoreId ? storeBySfdcId.get(c.sfdcStoreId) ?? null : null;
		return { ...c, localStoreId: local?.localId ?? null, storeName: local?.name ?? null };
	});
	return { ok: true, issues, storesTotal: stores.length };
}
