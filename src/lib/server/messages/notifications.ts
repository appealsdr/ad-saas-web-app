/**
 * Pure aggregation of unread App Messages (Case + Store + Account) into topbar
 * notification items. Kept free of I/O so it can be unit-tested.
 *
 * Tenant safety: callers only pass messages fetched for this tenant's own
 * Salesforce ids, and destinations are built from the tenant's LOCAL store ids —
 * a message whose store/case can't be mapped back to a tenant store gets a
 * generic destination, never another tenant's data.
 */
import { htmlToText } from '$lib/server/sanitize';
import type { AppMessageWithContext } from '$lib/types/app-message';

const PREVIEW_LENGTH = 140;

function previewOf(body: string | null): string {
	// A space for each tag boundary that separates words, then undo the sanitizer's escaping.
	const spaced = (body ?? '').replace(/<(br|\/p|\/div|\/li|\/h\d)\b[^>]*>/gi, '$& ');
	const text = htmlToText(spaced)
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&')
		.replace(/\s+/g, ' ')
		.trim();
	return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH - 1)}…` : text;
}

export interface MessageNotificationItem {
	id: string;
	title: string;
	subtitle: string;
	/** Plain-text start of the message. */
	preview: string;
	/** Which conversation it is in — drives the per-level counts on the left menu. */
	context: 'case' | 'store' | 'account';
	href: string;
	createdAt: string | null;
}

export interface MessageNotificationInput {
	/** Unread messages already fetched per context (undefined = that context failed to load). */
	case?: AppMessageWithContext[];
	store?: AppMessageWithContext[];
	account?: AppMessageWithContext[];
	/** Signed-in user's Salesforce Contact; their own messages are excluded. */
	currentContactId: string | null;
	/** SF Store__c id → local store. */
	storeBySfdcId: Map<string, { id: string; name: string }>;
	/** SF Case id → local store (for destinations) + case number is on the message. */
	caseStoreById: Map<string, { id: string; name: string } | null>;
}

function authorOf(m: AppMessageWithContext): string {
	return m.displayName ?? m.senderContactName ?? m.createdByName ?? 'Someone';
}

export function aggregateMessageNotifications(input: MessageNotificationInput): MessageNotificationItem[] {
	const seen = new Set<string>();
	const items: MessageNotificationItem[] = [];

	const push = (
		m: AppMessageWithContext,
		context: MessageNotificationItem['context'],
		subtitle: string,
		href: string
	) => {
		if (seen.has(m.Id)) return; // dedupe across contexts / overlapping fetches
		seen.add(m.Id);
		items.push({
			id: m.Id,
			title: `New message from ${authorOf(m)}`,
			subtitle,
			context,
			preview: previewOf(m.body),
			href,
			createdAt: m.createdAt
		});
	};
	const eligible = (m: AppMessageWithContext) =>
		!m.messageRead && !(input.currentContactId && m.senderContactId === input.currentContactId);

	for (const m of input.case ?? []) {
		if (!eligible(m)) continue;
		const store = input.caseStoreById.get(m.contextId) ?? null;
		push(
			m,
			'case',
			`Case ${m.caseNumber ?? ''}${store ? ` · ${store.name}` : ''}`.trim(),
			store ? `/stores/${store.id}/issues/${m.contextId}` : '/issues'
		);
	}
	for (const m of input.store ?? []) {
		if (!eligible(m)) continue;
		const store = input.storeBySfdcId.get(m.contextId) ?? null;
		push(
			m,
			'store',
			store ? `Store: ${store.name}` : 'Store',
			store ? `/stores/${store.id}#store-messages` : '/stores'
		);
	}
	for (const m of input.account ?? []) {
		if (!eligible(m)) continue;
		push(m, 'account', 'Account messages', '/accounts#account-messages');
	}

	items.sort((a, b) => {
		const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
		const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
		return tb - ta;
	});
	return items;
}
