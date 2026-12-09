/**
 * SPN (Amazon Service Provider Network) access for one store: a walkthrough video, then the client confirms that
 * they granted access in Seller Central. Nothing is verified with Amazon — the confirmation is the record.
 */
import { error, fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { env } from '$env/dynamic/private';
import { sql } from '$lib/server/db';
import { syncStoreAccessToSalesforce } from '$lib/server/salesforce/store-access';
import { SPN_CONFIG } from '$lib/spn-config';

/** SPN_SELLER_CENTRAL_URL when it is an https link, otherwise the default. */
function sellerCentralUrl() {
	const url = env.SPN_SELLER_CENTRAL_URL?.trim();
	return url?.startsWith('https://') ? url : SPN_CONFIG.sellerCentralUrl;
}

/** The store, only when it belongs to the signed-in user's account. */
async function ownedStore(storeId: string, userId: string) {
	const [store] = await sql<{ id: string; name: string; spn_access_granted: boolean | null; spn_access_updated_at: Date | null; confirmed_by: string | null }[]>`
		SELECT s.id, s.name, s.spn_access_granted, s.spn_access_updated_at, c.display_name AS confirmed_by
		FROM stores s
		JOIN users u ON u.id = ${userId} AND u.account_id = s.account_id
		LEFT JOIN users c ON c.id = s.spn_access_updated_by
		WHERE s.id::text = ${storeId}`;
	if (!store) throw error(404, 'Store not found.');
	return store;
}

export const load: PageServerLoad = async ({ params, locals }) => {
	if (!locals.user) throw redirect(303, '/login');
	const store = await ownedStore(params.id, locals.user.id);
	return {
		store: { id: store.id, name: store.name },
		granted: store.spn_access_granted === true,
		grantedAt: store.spn_access_granted ? (store.spn_access_updated_at?.toISOString() ?? null) : null,
		grantedBy: store.spn_access_granted ? store.confirmed_by : null,
		videoPath: SPN_CONFIG.videoPath,
		sellerUrl: sellerCentralUrl()
	};
};

async function setAccess(storeId: string, userId: string, granted: boolean) {
	// Only a real change is stamped, so a repeated click keeps the original date.
	await sql`
		UPDATE stores SET spn_access_granted = ${granted}, spn_access_updated_at = now(), spn_access_updated_by = ${userId}
		WHERE id = ${storeId} AND spn_access_granted IS DISTINCT FROM ${granted}`;
	// Runs even without a change: submitting again retries a failed Salesforce write.
	await syncStoreAccessToSalesforce(storeId);
}

export const actions: Actions = {
	confirm: async ({ request, params, locals }) => {
		if (!locals.user) throw redirect(303, '/login');
		const store = await ownedStore(params.id, locals.user.id);
		if ((await request.formData()).get('completed') !== 'on') {
			return fail(400, { error: 'Tick the box to confirm you have completed the steps.' });
		}
		await setAccess(store.id, locals.user.id, true);
		return { success: 'Thank you. SPN access is marked as granted.' };
	},
	revoke: async ({ params, locals }) => {
		if (!locals.user) throw redirect(303, '/login');
		const store = await ownedStore(params.id, locals.user.id);
		await setAccess(store.id, locals.user.id, false);
		return { success: 'SPN access is marked as not granted.' };
	}
};
