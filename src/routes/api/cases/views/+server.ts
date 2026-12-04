/** POST /api/cases/views — create a saved Cases view for the signed-in user. */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseCaseViewInput } from '$lib/cases/case-views';
import { accountIdForUser, createCaseView } from '$lib/server/cases/case-views';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) throw error(401, 'Sign in required.');
	const accountId = await accountIdForUser(locals.user.id);
	if (!accountId) throw error(403, 'No account.');

	const body = await request.json().catch(() => null);
	const parsed = parseCaseViewInput(body);
	if (!parsed.ok) throw error(422, parsed.error);

	const result = await createCaseView(accountId, locals.user.id, parsed.value);
	if (!result.ok) throw error(result.status, result.error);
	return json({ view: result.view }, { status: 201, headers: { 'cache-control': 'no-store' } });
};
