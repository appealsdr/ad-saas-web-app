/**
 * POST /api/payments/:paymentId/subscribe
 *
 * Starts the monthly Stripe subscription for the subscription contract behind this Payment__c and returns the
 * Stripe page to send the client to. Amount, contract and ownership are all read on the server.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { sql } from '$lib/server/db';
import { startCustomSubscription } from '$lib/server/custom_billing';
import { BalanceError } from '$lib/server/payments/balance';
import { logError, describeError } from '$lib/server/error_log';

export const POST: RequestHandler = async ({ params, locals, url }) => {
	if (!locals.user) throw error(401, 'Sign in required.');
	const [u] = await sql<{ account_id: string | null }[]>`SELECT account_id FROM users WHERE id = ${locals.user.id} LIMIT 1`;
	if (!u?.account_id) throw error(403, 'No account.');
	try {
		return json(await startCustomSubscription(
			u.account_id,
			{ id: locals.user.id, email: locals.user.email, displayName: locals.user.displayName },
			params.paymentId,
			url.origin
		));
	} catch (e) {
		const d = describeError(e);
		await logError({
			source: 'custom_billing', operation: 'start', severity: e instanceof BalanceError && e.status < 500 ? 'warn' : 'error',
			userId: locals.user.id, accountId: u.account_id, errorMessage: d.errorMessage, stack: d.stack, context: { paymentId: params.paymentId }
		});
		if (e instanceof BalanceError) throw error(e.status, e.message);
		throw error(502, 'Could not start the subscription. Please try again.');
	}
};
