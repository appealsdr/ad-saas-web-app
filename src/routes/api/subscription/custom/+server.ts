/**
 * POST /api/subscription/custom   { storeId?, termMonths, casesPerMonth?, phone?, bestTime?, needs }
 *
 * Asks for custom subscription pricing: creates a Salesforce Opportunity for the signed-in user's account.
 * Account and contact come from the session, never from the body.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { sql } from '$lib/server/db';
import { CustomSubscriptionError, parseCustomSubscriptionRequest, requestCustomSubscription } from '$lib/server/custom_subscription';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) throw error(401, 'Sign in required.');
	const body = await request.json().catch(() => null);
	const [u] = await sql<{ account_id: string | null }[]>`SELECT account_id FROM users WHERE id = ${locals.user.id} LIMIT 1`;
	if (!u?.account_id) throw error(403, 'No account.');
	try {
		await requestCustomSubscription(u.account_id, locals.user, parseCustomSubscriptionRequest(body));
	} catch (e) {
		if (e instanceof CustomSubscriptionError) throw error(e.status, e.message);
		throw e;
	}
	return json({ ok: true }, { status: 201 });
};
