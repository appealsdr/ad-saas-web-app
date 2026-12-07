/**
 * Mirrors a store's two Amazon access grants onto Salesforce Store__c:
 *   SP-API — stores.spapi_status, set by the OAuth flow
 *   SPN    — stores.spn_access_granted, confirmed by the client (/stores/[id]/spn)
 *
 * The app is the source of truth. A grant the app knows nothing about (never connected / never answered) is not
 * written, so a value staff set by hand in Salesforce survives. Fields to create: docs/spn-access.md.
 */
import { sql } from '../db';
import { sobjectUpdate, SalesforceApiError } from './client';
import { logError } from '../error_log';

export const SF_ACCESS_FIELDS = {
	spapiGranted: 'SP_API_Access_Granted__c',      // Checkbox
	spapiConnectedAt: 'SP_API_Connected_At__c',    // DateTime (shared with the Amazon monitor)
	spnGranted: 'SPN_Access_Granted__c',           // Checkbox
	spnGrantedAt: 'SPN_Access_Granted_At__c',      // DateTime
	spnConfirmedBy: 'SPN_Access_Confirmed_By__c'   // Email
} as const;

interface Row {
	account_id: string;
	sfdc_store_id: string | null;
	spapi_status: string;
	spapi_connected_at: Date | null;
	spn_access_granted: boolean | null;
	spn_access_updated_at: Date | null;
	confirmed_by: string | null;
}

/** Best-effort and never throws: a missing field or a Salesforce outage is logged and blocks nothing. */
export async function syncStoreAccessToSalesforce(storeId: string): Promise<void> {
	try {
		const [s] = await sql<Row[]>`
			SELECT s.account_id, s.sfdc_store_id, s.spapi_status, s.spapi_connected_at,
			       s.spn_access_granted, s.spn_access_updated_at, u.email AS confirmed_by
			FROM stores s LEFT JOIN users u ON u.id = s.spn_access_updated_by
			WHERE s.id = ${storeId}`;
		if (!s?.sfdc_store_id) return;

		const f = SF_ACCESS_FIELDS;
		const updates: Record<string, unknown>[] = [];
		if (s.spapi_status !== 'disconnected') {
			updates.push({ [f.spapiGranted]: s.spapi_status === 'connected', [f.spapiConnectedAt]: s.spapi_connected_at?.toISOString() ?? null });
		}
		if (s.spn_access_granted !== null) {
			updates.push({
				[f.spnGranted]: s.spn_access_granted,
				[f.spnGrantedAt]: s.spn_access_granted ? (s.spn_access_updated_at?.toISOString() ?? null) : null,
				[f.spnConfirmedBy]: s.spn_access_granted ? s.confirmed_by : null
			});
		}
		// One update per grant, so a field missing for one does not lose the other.
		for (const body of updates) {
			try {
				await sobjectUpdate('Store__c', s.sfdc_store_id, body);
			} catch (e) {
				await logError({
					source: 'salesforce.store_access', operation: 'update_store', severity: 'warn', accountId: s.account_id, sfdcObject: 'Store__c',
					errorCode: e instanceof SalesforceApiError ? e.errorCode : undefined,
					errorMessage: e instanceof Error ? e.message : String(e),
					context: { storeId, sfdcStoreId: s.sfdc_store_id, fields: Object.keys(body) }
				});
			}
		}
	} catch (e) {
		await logError({ source: 'salesforce.store_access', operation: 'sync', severity: 'warn', errorMessage: e instanceof Error ? e.message : String(e), context: { storeId } });
	}
}
