/**
 * Notifications for the topbar bell:
 *   - unread App Messages (Case_Message__c, Message_Read__c empty) from all three
 *     contexts — Case, Store and Account — excluding the signed-in user's own
 *     messages. A context that fails to load is skipped; the rest still return.
 *   - "activities required by customer" — pending Case_File__c
 *     (required-file) rows — across every case/store in the account.
 */
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { sql } from '$lib/server/db';
import {
	listRequiredFilesForStores,
	listRequiredFilesForCases,
	listRequiredFilesForAccountStores,
	listRequiredFilesForAccountCases,
	listCasesForAccount,
	listCasesForStores,
	listRecentAppMessagesForContexts,
	listRecentCaseMessagesForAccount
} from '$lib/server/salesforce';
import { isSalesforceId } from '$lib/server/salesforce/soql';
import { getCaseAssignees, getContactForUser, isAssistantUser, caseIdsAssignedToUser } from '$lib/server/assistants/access';
import { aggregateMessageNotifications } from '$lib/server/messages/notifications';

const NOTIFICATION_LIMIT = 4;
const CASE_SCAN_LIMIT = 200;
const MESSAGE_SCAN_LIMIT = 100; // per context

interface StoreRow {
	id: string;
	name: string;
	sfdc_store_id: string | null;
}

export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) return json({ items: [], total: 0 });

	const [user] = await sql<
		{ account_id: string | null; sfdc_contact_id: string | null; sfdc_account_id: string | null }[]
	>`
		SELECT u.account_id, u.sfdc_contact_id, COALESCE(a.sfdc_account_id, u.sfdc_account_id) AS sfdc_account_id
		FROM users u LEFT JOIN accounts a ON a.id = u.account_id
		WHERE u.id = ${locals.user.id} LIMIT 1
	`;
	if (!user?.account_id) return json({ items: [], total: 0 });

	const assistant = await isAssistantUser(locals.user.id);
	const stores = assistant
		? await sql<StoreRow[]>`
			SELECT s.id, s.name, s.sfdc_store_id FROM stores s
			JOIN store_assistants sa ON sa.store_id = s.id
			JOIN account_contacts ac ON ac.id = sa.contact_id AND ac.user_id = ${locals.user.id}
			WHERE s.account_id = ${user.account_id}
		`
		: await sql<StoreRow[]>`
			SELECT id, name, sfdc_store_id FROM stores WHERE account_id = ${user.account_id}
		`;
	const storeBySfdcId = new Map(
		stores.filter((s) => s.sfdc_store_id).map((s) => [s.sfdc_store_id as string, s])
	);
	const sfdcStoreIds = [...storeBySfdcId.keys()];

	const ctx = { userId: locals.user.id, accountId: user.account_id };
	// Account-wide scope: filter by Store → Account (server-side id), not by Id lists.
	// An assistant is scoped to their stores, not the whole Salesforce account.
	const sfdcAccountId = !assistant && isSalesforceId(user.sfdc_account_id) ? user.sfdc_account_id : null;
	const casesResult = sfdcAccountId
		? await listCasesForAccount(sfdcAccountId, ctx)
		: sfdcStoreIds.length
			? await listCasesForStores(sfdcStoreIds, ctx)
			: { ok: true as const, cases: [] };
	let cases = casesResult.ok ? casesResult.cases : [];
	// Cases are for their assignee: an assistant sees only theirs; everyone else is not notified about
	// cases handed to someone else (unless tagged in a message there).
	const myContact = await getContactForUser(locals.user.id);
	const localStoreBySfdc = new Map(stores.filter((s) => s.sfdc_store_id).map((s) => [s.sfdc_store_id as string, s.id]));
	const assignees = await getCaseAssignees(
		cases.map((c) => ({ caseId: c.Id, storeId: (c.sfdcStoreId && localStoreBySfdc.get(c.sfdcStoreId)) || null }))
	);
	const assignedToMe = (caseId: string) => {
		const a = assignees.get(caseId);
		return !a || !myContact || a.contactId === myContact.contactId;
	};
	if (assistant) {
		const mine = await caseIdsAssignedToUser(locals.user.id, cases.map((c) => c.Id));
		cases = cases.filter((c) => mine.has(c.Id));
	}
	const mentionedRows = myContact
		? await sql<{ sfdc_message_id: string }[]>`
			SELECT sfdc_message_id FROM message_mentions WHERE contact_id = ${myContact.contactId} AND created_at > now() - interval '30 days'
		`
		: [];
	const mentionedIds = new Set(mentionedRows.map((r) => r.sfdc_message_id));
	const visibleCaseIds = new Set(cases.map((c) => c.Id));
	const caseNumberById = new Map(cases.map((c) => [c.Id, c.CaseNumber]));
	const caseStoreById = new Map(
		cases.map((c) => [c.Id, c.sfdcStoreId ? (storeBySfdcId.get(c.sfdcStoreId) ?? null) : null])
	);
	const caseIds = cases.map((c) => c.Id);

	const scanCaseIds = caseIds.slice(0, CASE_SCAN_LIMIT);
	const unreadOnly = { unreadOnly: true };
	const failed = { ok: false as const, error: 'unavailable' };
	const noFiles = Promise.resolve({ ok: true as const, files: [] });
	const noMessages = Promise.resolve({ ok: true as const, messages: [] });
	const [storeFilesResult, caseFilesResult, caseMsgs, storeMsgs, accountMsgs] = await Promise.all([
		sfdcAccountId
			? listRequiredFilesForAccountStores(sfdcAccountId)
			: sfdcStoreIds.length
				? listRequiredFilesForStores(sfdcStoreIds)
				: noFiles,
		sfdcAccountId
			? listRequiredFilesForAccountCases(sfdcAccountId)
			: caseIds.length
				? listRequiredFilesForCases(caseIds.slice(0, CASE_SCAN_LIMIT))
				: noFiles,
		// Each message context is fetched independently so one failure can't hide the others.
		sfdcAccountId
			? listRecentCaseMessagesForAccount(sfdcAccountId, MESSAGE_SCAN_LIMIT, ctx, unreadOnly).catch(() => failed)
			: scanCaseIds.length
				? listRecentAppMessagesForContexts('Case', scanCaseIds, MESSAGE_SCAN_LIMIT, ctx, unreadOnly).catch(() => failed)
				: noMessages,
		sfdcStoreIds.length
			? listRecentAppMessagesForContexts('Store__c', sfdcStoreIds, MESSAGE_SCAN_LIMIT, ctx, unreadOnly).catch(() => failed)
			: Promise.resolve({ ok: true as const, messages: [] }),
		user.sfdc_account_id
			? listRecentAppMessagesForContexts('Account', [user.sfdc_account_id], MESSAGE_SCAN_LIMIT, ctx, unreadOnly).catch(() => failed)
			: Promise.resolve({ ok: true as const, messages: [] })
	]);

	type Item = {
		id: string;
		title: string;
		subtitle: string;
		preview?: string;
		kind: 'message' | 'file';
		href: string;
		createdAt: string | null;
	};
	const items: Item[] = [];

	if (storeFilesResult.ok) {
		for (const f of storeFilesResult.files) {
			if (f.uploaded) continue;
			const store = storeBySfdcId.get(f.parentId) ?? null;
			items.push({
				id: f.id,
				kind: 'file',
				title: `Action required: ${f.name}`,
				subtitle: store ? `Store: ${store.name}` : 'Store',
				href: store ? `/stores/${store.id}` : '/stores',
				createdAt: f.createdAt ?? null
			});
		}
	}
	if (caseFilesResult.ok) {
		for (const f of caseFilesResult.files) {
			if (f.uploaded) continue;
			if (!visibleCaseIds.has(f.parentId) || !assignedToMe(f.parentId)) continue;
			const store = caseStoreById.get(f.parentId) ?? null;
			const caseNumber = caseNumberById.get(f.parentId) ?? null;
			items.push({
				id: f.id,
				kind: 'file',
				title: `Action required: ${f.name}`,
				subtitle: caseNumber ? `Case ${caseNumber}${store ? ` · ${store.name}` : ''}` : 'Case',
				href: store ? `/stores/${store.id}/issues/${f.parentId}` : '/issues',
				createdAt: f.createdAt ?? null
			});
		}
	}
	const messageItems = aggregateMessageNotifications({
			case: caseMsgs.ok
				? caseMsgs.messages.filter((m) => visibleCaseIds.has(m.contextId) && (assignedToMe(m.contextId) || mentionedIds.has(m.Id)))
				: undefined,
			store: storeMsgs.ok ? storeMsgs.messages : undefined,
			account: accountMsgs.ok ? accountMsgs.messages : undefined,
			currentContactId: user.sfdc_contact_id,
			storeBySfdcId,
			caseStoreById
		});
	items.push(...messageItems.map((m) => ({ ...m, kind: 'message' as const })));

	const unread = { account: 0, store: 0, case: 0 };
	for (const m of messageItems) unread[m.context]++;

	items.sort((a, b) => {
		const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
		const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
		return tb - ta;
	});

	return json({
		items: items.slice(0, NOTIFICATION_LIMIT).map(({ createdAt: _createdAt, ...rest }) => rest),
		total: items.length,
		/** Every pending id, so an older item moving up the list isn't announced as new. */
		ids: items.map((i) => i.id),
		/** Unread App Messages only — shown as the badge on the Messages tab. */
		messages: messageItems.length,
		/** The same messages per level — badges on the Accounts, Stores and Cases tabs. */
		unread
	});
};
