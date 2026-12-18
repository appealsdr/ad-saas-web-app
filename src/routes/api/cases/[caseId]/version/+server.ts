/**
 * Polled by the open case page: has the case, its messages or its required files
 * changed? Tenant rule: the Case's Store__c must be a store of the user's account.
 */
import { storeVisibleTo } from '$lib/server/assistants/access';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { sql } from '$lib/server/db';
import { fetchCaseVersion } from '$lib/server/salesforce';
import { isSalesforceId } from '$lib/server/cases/case-workspace';

export const GET: RequestHandler = async ({ params, locals }) => {
	if (!locals.user) throw error(401, 'Sign in required.');
	if (!isSalesforceId(params.caseId)) throw error(404, 'Case not found.');

	const result = await fetchCaseVersion(params.caseId, { userId: locals.user.id });
	if (!result.ok) {
		throw result.notFound ? error(404, 'Case not found.') : error(502, 'Could not check this case.');
	}
	const [store] = result.sfdcStoreId
		? await sql<{ id: string }[]>`
				SELECT s.id
				FROM stores s JOIN users u ON u.id = ${locals.user.id}
				WHERE s.sfdc_store_id = ${result.sfdcStoreId} AND s.account_id = u.account_id AND ${storeVisibleTo(locals.user.id)}
				LIMIT 1
			`
		: [];
	if (!store) throw error(404, 'Case not found.');

	return json({ version: result.version }, { headers: { 'cache-control': 'no-store' } });
};
