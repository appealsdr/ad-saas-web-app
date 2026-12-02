/** PATCH / DELETE /api/cases/views/{viewId} — change or remove one of the user's own views. */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseCaseViewInput } from '$lib/cases/case-views';
import { accountIdForUser, deleteCaseView, updateCaseView } from '$lib/server/cases/case-views';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function context(locals: App.Locals, viewId: string) {
	if (!locals.user) throw error(401, 'Sign in required.');
	if (!UUID.test(viewId)) throw error(404, 'View not found.');
	const accountId = await accountIdForUser(locals.user.id);
	if (!accountId) throw error(403, 'No account.');
	return { userId: locals.user.id, accountId };
}

export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	const { userId, accountId } = await context(locals, params.viewId);
	const parsed = parseCaseViewInput(await request.json().catch(() => null));
	if (!parsed.ok) throw error(422, parsed.error);
	const result = await updateCaseView(accountId, userId, params.viewId, parsed.value);
	if (!result.ok) throw error(result.status, result.error);
	return json({ view: result.view }, { headers: { 'cache-control': 'no-store' } });
};

export const DELETE: RequestHandler = async ({ params, locals }) => {
	const { userId, accountId } = await context(locals, params.viewId);
	if (!(await deleteCaseView(accountId, userId, params.viewId))) throw error(404, 'View not found.');
	return json({ ok: true }, { headers: { 'cache-control': 'no-store' } });
};
