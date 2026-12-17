import { describe, it, expect } from 'vitest';
import { assistantRouteGuard } from '../../src/lib/server/assistants/guard';
import { extractMentionedContactIds, sanitizeMessageHtml } from '../../src/lib/server/sanitize';

describe('assistantRouteGuard', () => {
	const id = '11111111-1111-1111-1111-111111111111';
	it('lets assistants into cases, stores and store chat', () => {
		for (const p of ['/issues', '/issues/500xx', `/stores`, `/stores/${id}`, `/stores/${id}/chat`, `/stores/${id}/issues/500xx`, '/api/notifications']) {
			expect(assistantRouteGuard(p, 'GET').allow, p).toBe(true);
		}
	});
	it('closes billing, accounts, dashboard and Amazon connection pages', () => {
		for (const p of ['/dashboard', '/accounts', '/accounts/subscription', '/payments', '/messages', `/stores/${id}/spn`, `/stores/${id}/services`, '/api/checkout', '/auth/spapi']) {
			const r = assistantRouteGuard(p, 'GET');
			expect(r.allow, p).toBe(false);
		}
		expect(assistantRouteGuard('/dashboard', 'GET')).toEqual({ allow: false, redirectTo: '/issues' });
		expect(assistantRouteGuard('/payments', 'POST')).toEqual({ allow: false, redirectTo: null });
	});
	it('allows only chat and file actions on a store', () => {
		expect(assistantRouteGuard(`/stores/${id}`, 'POST', '?/upload_doc').allow).toBe(true);
		expect(assistantRouteGuard(`/stores/${id}`, 'POST', '?/post_message').allow).toBe(true);
		for (const a of ['edit_store', 'set_store_point_of_contact', 'sync_store', 'add_store_assistant']) {
			expect(assistantRouteGuard(`/stores/${id}`, 'POST', `?/${a}`).allow, a).toBe(false);
		}
		expect(assistantRouteGuard('/stores', 'POST', '?/create_store').allow).toBe(false);
	});
	it('allows case actions', () => {
		expect(assistantRouteGuard('/issues/500xx', 'POST', '?/assign_case').allow).toBe(true);
	});
});

describe('mentions in messages', () => {
	const id = '22222222-2222-2222-2222-222222222222';
	it('keeps a mention chip through sanitizing and extracts its contact id', () => {
		const html = sanitizeMessageHtml(`<p><span class="mention" data-contact="${id}" onclick="x()">@Ann</span> check</p>`);
		expect(html).toContain('data-contact');
		expect(html).not.toContain('onclick');
		expect(extractMentionedContactIds(html)).toEqual([id]);
	});
	it('ignores forged ids', () => {
		expect(extractMentionedContactIds('<span data-contact="not-a-uuid">x</span>')).toEqual([]);
	});
});
