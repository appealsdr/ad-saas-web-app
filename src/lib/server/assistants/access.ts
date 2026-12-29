/**
 * Assistants and case assignment.
 *
 * Model
 *  - An assistant is an app user (users.role = 'assistant') with an account_contacts row.
 *  - Store level: store_assistants says which stores an assistant can open. The store page is
 *    read-only for them (the routes and the hook enforce that), chat and store files still work.
 *  - Case level: case_assignments says who a Case is assigned to. A Case with no row belongs to the
 *    store's point of contact. An assistant works only on Cases assigned to them.
 *
 * Everything here is keyed by LOCAL ids the server derived itself; a Salesforce Case id coming from
 * the browser is only ever compared against the store it was already verified to belong to.
 */
import { sql } from '$lib/server/db';
import { sobjectUpdate, SalesforceApiError } from '$lib/server/salesforce/client';
import { logError, describeError } from '$lib/server/error_log';

/** Case lookup to the Contact the case is assigned to. Staff's Salesforce flow emails them when it changes. */
export const CASE_ASSIGNED_CONTACT_FIELD = 'ContactId';

/**
 * SQL condition: the store `s.id` is visible to `userId`. Everyone but an assistant sees every store
 * of their account (the account match is done by the caller); an assistant sees only the stores they
 * are attached to. Append with `AND ${storeVisibleTo(userId)}` to a query that has `stores s` in scope.
 */
export function storeVisibleTo(userId: string) {
	return sql`(
		NOT EXISTS (SELECT 1 FROM users vu WHERE vu.id = ${userId} AND vu.role = 'assistant')
		OR EXISTS (
			SELECT 1 FROM store_assistants vsa
			JOIN account_contacts vac ON vac.id = vsa.contact_id
			WHERE vsa.store_id = s.id AND vac.user_id = ${userId}
		)
	)`;
}

export interface ContactSummary {
	contactId: string;
	userId: string | null;
	name: string;
	firstName?: string;
	lastName?: string;
	phone?: string | null;
	email: string;
	role: string | null;
	sfdcContactId: string | null;
}

interface ContactRow {
	contact_id: string;
	user_id: string | null;
	first_name: string | null;
	last_name: string;
	email: string;
	phone?: string | null;
	role: string | null;
	sfdc_contact_id: string | null;
}

function toSummary(r: ContactRow): ContactSummary {
	return {
		contactId: r.contact_id,
		userId: r.user_id,
		name: `${r.first_name ? r.first_name + ' ' : ''}${r.last_name}`.trim(),
		firstName: r.first_name ?? '',
		lastName: r.last_name,
		phone: r.phone ?? null,
		email: r.email,
		role: r.role,
		sfdcContactId: r.sfdc_contact_id
	};
}

/** The signed-in user's own account_contacts row. */
export async function getContactForUser(userId: string): Promise<ContactSummary | null> {
	const [row] = await sql<ContactRow[]>`
		SELECT ac.id AS contact_id, ac.user_id, ac.first_name, ac.last_name, ac.email, u.role, ac.sfdc_contact_id
		FROM account_contacts ac JOIN users u ON u.id = ac.user_id
		WHERE ac.user_id = ${userId}
		LIMIT 1
	`;
	return row ? toSummary(row) : null;
}

/** Assistants attached to a store. */
export async function listStoreAssistants(storeId: string): Promise<ContactSummary[]> {
	const rows = await sql<ContactRow[]>`
		SELECT ac.id AS contact_id, ac.user_id, ac.first_name, ac.last_name, ac.email, ac.phone, u.role, ac.sfdc_contact_id
		FROM store_assistants sa
		JOIN account_contacts ac ON ac.id = sa.contact_id
		LEFT JOIN users u ON u.id = ac.user_id
		WHERE sa.store_id = ${storeId}
		ORDER BY ac.last_name, ac.first_name
	`;
	return rows.map(toSummary);
}

/** Assistants of the account that are not yet attached to this store (for the "add existing" picker). */
export async function listAttachableAssistants(accountId: string, storeId: string): Promise<ContactSummary[]> {
	const rows = await sql<ContactRow[]>`
		SELECT ac.id AS contact_id, ac.user_id, ac.first_name, ac.last_name, ac.email, u.role, ac.sfdc_contact_id
		FROM account_contacts ac JOIN users u ON u.id = ac.user_id
		WHERE ac.account_id = ${accountId} AND u.role = 'assistant' AND u.is_active
		  AND NOT EXISTS (SELECT 1 FROM store_assistants sa WHERE sa.store_id = ${storeId} AND sa.contact_id = ac.id)
		ORDER BY ac.last_name, ac.first_name
	`;
	return rows.map(toSummary);
}

/**
 * Who a Case of this store can be assigned to: the store's point of contact, the store's assistants
 * and the account's other team members (owner / admin / member). Assistants of other stores are not
 * offered — they could not open the case.
 */
export async function listAssignableContacts(storeId: string): Promise<ContactSummary[]> {
	const rows = await sql<ContactRow[]>`
		SELECT ac.id AS contact_id, ac.user_id, ac.first_name, ac.last_name, ac.email, u.role, ac.sfdc_contact_id
		FROM stores s
		JOIN account_contacts ac ON ac.account_id = s.account_id
		JOIN users u ON u.id = ac.user_id AND u.is_active
		WHERE s.id = ${storeId}
		  AND (
			u.role <> 'assistant'
			OR EXISTS (SELECT 1 FROM store_assistants sa WHERE sa.store_id = s.id AND sa.contact_id = ac.id)
		  )
		ORDER BY (ac.id = s.point_of_contact_id) DESC, ac.last_name, ac.first_name
	`;
	return rows.map(toSummary);
}

export interface CaseAssignee {
	contactId: string;
	userId: string | null;
	name: string;
	/** True when nobody was assigned explicitly and the store's point of contact is shown. */
	isDefault: boolean;
}

/**
 * Assignee of each Case (explicit assignment, else the store's point of contact).
 * `stores` maps a Case to its local store so the default can be resolved.
 */
export async function getCaseAssignees(
	cases: { caseId: string; storeId: string | null }[]
): Promise<Map<string, CaseAssignee | null>> {
	const out = new Map<string, CaseAssignee | null>();
	if (cases.length === 0) return out;
	const caseIds = [...new Set(cases.map((c) => c.caseId))];
	const storeIds = [...new Set(cases.map((c) => c.storeId).filter((s): s is string => !!s))];

	const explicit = await sql<(ContactRow & { sfdc_case_id: string })[]>`
		SELECT ca.sfdc_case_id, ac.id AS contact_id, ac.user_id, ac.first_name, ac.last_name, ac.email,
		       NULL::text AS role, ac.sfdc_contact_id
		FROM case_assignments ca JOIN account_contacts ac ON ac.id = ca.contact_id
		WHERE ca.sfdc_case_id IN ${sql(caseIds)}
	`;
	const byCase = new Map(explicit.map((r) => [r.sfdc_case_id, r]));

	const defaults = storeIds.length
		? await sql<(ContactRow & { store_id: string })[]>`
			SELECT s.id AS store_id, ac.id AS contact_id, ac.user_id, ac.first_name, ac.last_name, ac.email,
			       NULL::text AS role, ac.sfdc_contact_id
			FROM stores s JOIN account_contacts ac ON ac.id = s.point_of_contact_id
			WHERE s.id IN ${sql(storeIds)}
		`
		: [];
	const defaultByStore = new Map(defaults.map((r) => [r.store_id, r]));

	for (const c of cases) {
		const e = byCase.get(c.caseId);
		if (e) {
			const s = toSummary(e);
			out.set(c.caseId, { contactId: s.contactId, userId: s.userId, name: s.name, isDefault: false });
			continue;
		}
		const d = c.storeId ? defaultByStore.get(c.storeId) : undefined;
		if (d) {
			const s = toSummary(d);
			out.set(c.caseId, { contactId: s.contactId, userId: s.userId, name: s.name, isDefault: true });
		} else {
			out.set(c.caseId, null);
		}
	}
	return out;
}

export async function getCaseAssignee(caseId: string, storeId: string): Promise<CaseAssignee | null> {
	return (await getCaseAssignees([{ caseId, storeId }])).get(caseId) ?? null;
}

/** Case ids of the given list that are assigned (explicitly) to this user's contact. */
export async function caseIdsAssignedToUser(userId: string, caseIds: string[]): Promise<Set<string>> {
	if (caseIds.length === 0) return new Set();
	const rows = await sql<{ sfdc_case_id: string }[]>`
		SELECT ca.sfdc_case_id
		FROM case_assignments ca JOIN account_contacts ac ON ac.id = ca.contact_id
		WHERE ac.user_id = ${userId} AND ca.sfdc_case_id IN ${sql(caseIds)}
	`;
	return new Set(rows.map((r) => r.sfdc_case_id));
}

/** Is this user an assistant? (Their role is read fresh: it is not carried in the session.) */
export async function isAssistantUser(userId: string): Promise<boolean> {
	const [row] = await sql<{ role: string }[]>`SELECT role FROM users WHERE id = ${userId} LIMIT 1`;
	return row?.role === 'assistant';
}

/**
 * May this user open / work on this Case? Everyone but an assistant: yes (store access is checked
 * separately). An assistant: only when the Case is assigned to them.
 */
export async function userMayWorkOnCase(userId: string, caseId: string): Promise<boolean> {
	if (!(await isAssistantUser(userId))) return true;
	return (await caseIdsAssignedToUser(userId, [caseId])).has(caseId);
}

export type AssignResult = { ok: true; assignee: ContactSummary } | { ok: false; status: number; error: string };

/**
 * Assign a Case to a contact. The contact must be one the store offers (listAssignableContacts).
 * Writes the local assignment, then mirrors it to Salesforce best-effort (a failure is logged and
 * does not undo the assignment — Salesforce is the notification channel, not the source of truth).
 */
export async function assignCase(args: {
	storeId: string;
	caseId: string;
	contactId: string;
	/** Null when staff act from the admin console: they are not customer users. */
	actorUserId: string | null;
	accountId: string;
}): Promise<AssignResult> {
	const candidates = await listAssignableContacts(args.storeId);
	const target = candidates.find((c) => c.contactId === args.contactId);
	if (!target) return { ok: false, status: 400, error: 'That person cannot be assigned to this case.' };

	await sql`
		INSERT INTO case_assignments (sfdc_case_id, store_id, contact_id, assigned_by)
		VALUES (${args.caseId}, ${args.storeId}, ${target.contactId}, ${args.actorUserId})
		ON CONFLICT (sfdc_case_id) DO UPDATE
		SET contact_id = EXCLUDED.contact_id, assigned_by = EXCLUDED.assigned_by,
		    assigned_at = now(), store_id = EXCLUDED.store_id
	`;
	await syncCaseAssigneeToSalesforce(args.caseId, target.sfdcContactId, args.actorUserId, args.accountId);
	return { ok: true, assignee: target };
}

async function syncCaseAssigneeToSalesforce(
	caseId: string,
	sfdcContactId: string | null,
	userId: string | null,
	accountId: string
): Promise<void> {
	if (!sfdcContactId) return; // no Salesforce Contact yet: the local assignment still stands
	try {
		await sobjectUpdate('Case', caseId, { [CASE_ASSIGNED_CONTACT_FIELD]: sfdcContactId });
	} catch (e) {
		await logError({
			source: 'assistants.case_assignment',
			operation: 'sync_salesforce',
			severity: 'warn',
			userId,
			accountId,
			sfdcObject: 'Case',
			errorCode: e instanceof SalesforceApiError ? e.errorCode : undefined,
			errorMessage: e instanceof Error ? e.message : String(e),
			context: { caseId, field: CASE_ASSIGNED_CONTACT_FIELD }
		});
	}
}

/** Attach an assistant (an existing account_contacts row with the assistant role) to a store. */
export async function addStoreAssistant(args: {
	storeId: string;
	accountId: string;
	contactId: string;
	actorUserId: string | null;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
	const [row] = await sql<{ id: string }[]>`
		SELECT ac.id FROM account_contacts ac JOIN users u ON u.id = ac.user_id
		WHERE ac.id = ${args.contactId} AND ac.account_id = ${args.accountId} AND u.role = 'assistant'
	`;
	if (!row) return { ok: false, status: 404, error: 'Assistant not found on this account.' };
	await sql`
		INSERT INTO store_assistants (store_id, contact_id, created_by)
		VALUES (${args.storeId}, ${args.contactId}, ${args.actorUserId})
		ON CONFLICT DO NOTHING
	`;
	return { ok: true };
}

/** Detach an assistant from a store; their cases there go back to the store's point of contact. */
export async function removeStoreAssistant(storeId: string, contactId: string): Promise<void> {
	try {
		await sql.begin(async (tx) => {
			await tx`DELETE FROM case_assignments WHERE store_id = ${storeId} AND contact_id = ${contactId}`;
			await tx`DELETE FROM store_assistants WHERE store_id = ${storeId} AND contact_id = ${contactId}`;
		});
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'assistants.store', operation: 'remove', errorMessage: d.errorMessage, stack: d.stack, context: { storeId, contactId } });
		throw e;
	}
}

// ─── Mentions ───────────────────────────────────────────────────────────

/** Contacts of the store's account that can be tagged in a conversation of this store. */
export async function listMentionableContacts(storeId: string): Promise<ContactSummary[]> {
	return listAssignableContacts(storeId);
}

/** Remember who a message tagged (only contacts the store offers are accepted). */
export async function recordMentions(args: {
	storeId: string;
	messageId: string;
	contextType: string;
	contextId: string;
	contactIds: string[];
	actorUserId: string;
}): Promise<string[]> {
	if (args.contactIds.length === 0) return [];
	const allowed = new Set((await listMentionableContacts(args.storeId)).map((c) => c.contactId));
	const ids = [...new Set(args.contactIds)].filter((id) => allowed.has(id));
	for (const id of ids) {
		await sql`
			INSERT INTO message_mentions (sfdc_message_id, contact_id, context_type, context_id, created_by)
			VALUES (${args.messageId}, ${id}, ${args.contextType}, ${args.contextId}, ${args.actorUserId})
			ON CONFLICT DO NOTHING
		`;
	}
	return ids;
}
