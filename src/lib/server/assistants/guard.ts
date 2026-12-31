/**
 * Where an assistant may go. Everything not listed is closed to them, so a page added later is
 * private to the rest of the team until someone decides an assistant should see it.
 *
 * Pure (no I/O) so it can be unit-tested. The hook applies it to every request of an assistant;
 * the routes it lets through still check store / case access themselves.
 */

/** Page and API prefixes an assistant may use. */
const ALLOWED_PREFIXES = [
	'/issues',
	'/cases',
	'/help',
	'/stores',
	'/api/notifications',
	'/api/cases',
	'/api/stores',
	'/api/files',
	'/api/activity',
	'/auth/logout'
];

/** Store sub-pages that manage the store or its Amazon connection. */
const BLOCKED_STORE_SUBPAGES = new Set(['spn', 'services', 'subscriptions']);

/** Form actions on /stores/[id] an assistant may submit (chat, files). */
const ALLOWED_STORE_ACTIONS = new Set(['post_message', 'mark_read', 'upload_doc', 'clear_doc', 'send_message', 'set_priority']);

export type GuardResult = { allow: true } | { allow: false; redirectTo: string | null };

function underPrefix(pathname: string, prefix: string): boolean {
	return pathname === prefix || pathname.startsWith(prefix + '/');
}

export function assistantRouteGuard(pathname: string, method: string, search = ''): GuardResult {
	const safe = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
	const deny: GuardResult = { allow: false, redirectTo: safe ? '/issues' : null };

	if (pathname === '/') return { allow: true };
	if (!ALLOWED_PREFIXES.some((p) => underPrefix(pathname, p))) return deny;

	if (underPrefix(pathname, '/stores')) {
		const parts = pathname.split('/').filter(Boolean); // ['stores', id, sub?, ...]
		if (parts[2] && BLOCKED_STORE_SUBPAGES.has(parts[2])) return deny;
		if (!safe) {
			// Forms: no store creation or editing, no point-of-contact change, no SP-API sync.
			const action = search.startsWith('?/') ? search.slice(2).split('&')[0] : '';
			if (parts.length < 2 || !ALLOWED_STORE_ACTIONS.has(action)) return deny;
		}
	}
	return { allow: true };
}
