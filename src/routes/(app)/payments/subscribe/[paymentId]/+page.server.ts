import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { sql } from '$lib/server/db';
import { getSubscriptionOffer } from '$lib/server/custom_billing';
import { logError, describeError } from '$lib/server/error_log';

export const load: PageServerLoad = async ({ params, locals }) => {
	if (!locals.user) throw redirect(303, '/login');
	const [u] = await sql<{ account_id: string | null }[]>`SELECT account_id FROM users WHERE id = ${locals.user.id} LIMIT 1`;
	if (!u?.account_id) throw error(403, 'No account.');
	let found;
	try {
		found = await getSubscriptionOffer(u.account_id, params.paymentId);
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'custom_billing', operation: 'load_offer', userId: locals.user.id, accountId: u.account_id, errorMessage: d.errorMessage, stack: d.stack, context: { paymentId: params.paymentId } });
		throw error(502, 'Could not load this subscription right now. Please try again.');
	}
	// Not a subscription contract (or not this account's): the one-time payment page decides.
	if (!found) throw redirect(303, `/payments/pay/${encodeURIComponent(params.paymentId)}`);
	const { owned, ...offer } = found;
	return { offer };
};
