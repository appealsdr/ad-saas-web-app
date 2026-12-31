/**
 * GET /api/cases/search?q= — ids of the signed-in user's Cases whose description or messages contain `q`.
 * Tenant rule: only cases from listAccountCases (the same query as the Cases list) are read.
 */
import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { accountIdForUser } from '$lib/server/cases/case-views';
import { listAccountCases } from '$lib/server/cases/account-cases';
import { MIN_TEXT_QUERY, matchCaseText } from '$lib/server/cases/case-search';

export const GET: RequestHandler = async ({ url, locals }) => {
	if (!locals.user) throw error(401, 'Sign in required.');
	const query = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
	if (query.length < MIN_TEXT_QUERY) return json({ ids: [] });
	const accountId = await accountIdForUser(locals.user.id);
	if (!accountId) return json({ ids: [] });
	const cases = await listAccountCases(accountId, locals.user.id);
	if (!cases.ok) throw error(502, 'Could not search right now.');
	const ids = await matchCaseText(locals.user.id, accountId, cases.issues.map((c) => c.Id), query);
	return json({ ids: [...ids] }, { headers: { 'cache-control': 'no-store' } });
};
