/**
 * Admin console: which stores an assistant can open. Same rules as the customer app (assistants/access):
 * detaching a store also deletes the assistant's case assignments there, so those cases go back to the
 * store's point of contact.
 */
import { sql } from '$lib/server/db';
import { recordAudit, type AuditActor } from './audit';
import { ActionError, requireReason } from './actions';

export interface AssistantStores {
	stores: { id: string; name: string }[];
	/** userId → storeId → number of cases assigned to the assistant there. Attached stores only. */
	attached: Record<string, Record<string, number>>;
}

export async function listAssistantStores(accountId: string): Promise<AssistantStores> {
	const stores = await sql<{ id: string; name: string }[]>`
		SELECT id, name FROM stores WHERE account_id = ${accountId} ORDER BY name, id
	`;
	const rows = await sql<{ user_id: string; store_id: string; cases: number }[]>`
		SELECT ac.user_id, sa.store_id,
		       (SELECT COUNT(*)::int FROM case_assignments ca
		        WHERE ca.store_id = sa.store_id AND ca.contact_id = sa.contact_id) AS cases
		FROM store_assistants sa
		JOIN account_contacts ac ON ac.id = sa.contact_id AND ac.account_id = ${accountId}
		JOIN stores s ON s.id = sa.store_id AND s.account_id = ${accountId}
		WHERE ac.user_id IS NOT NULL
	`;
	const attached: AssistantStores['attached'] = {};
	for (const r of rows) (attached[r.user_id] ??= {})[r.store_id] = r.cases;
	return { stores: [...stores], attached };
}

/** Make `storeIds` the assistant's complete list of stores. */
export async function setAssistantStores(
	ctx: { actor: AuditActor; ip?: string | null },
	accountId: string,
	userId: string,
	storeIds: string[],
	reason: string | null
): Promise<{ message: string }> {
	const why = requireReason(reason);
	const wanted = [...new Set(storeIds)];

	return sql.begin(async (tx) => {
		const [user] = await tx<{ email: string; contact_id: string }[]>`
			SELECT u.email, ac.id AS contact_id
			FROM users u JOIN account_contacts ac ON ac.user_id = u.id AND ac.account_id = u.account_id
			WHERE u.id = ${userId} AND u.account_id = ${accountId} AND u.role = 'assistant'
			ORDER BY ac.id
			LIMIT 1
			FOR UPDATE OF u
		`;
		if (!user) throw new ActionError('Assistant not found on this account.', 404);

		const owned = await tx<{ id: string }[]>`SELECT id FROM stores WHERE account_id = ${accountId}`;
		const ownedIds = new Set(owned.map((s) => s.id));
		if (wanted.some((id) => !ownedIds.has(id))) throw new ActionError('Store not found on this account.', 404);

		const current = await tx<{ store_id: string }[]>`
			SELECT store_id FROM store_assistants WHERE contact_id = ${user.contact_id}
		`;
		const have = new Set(current.map((r) => r.store_id));
		const added = wanted.filter((id) => !have.has(id));
		const removed = [...have].filter((id) => !wanted.includes(id));
		if (!added.length && !removed.length) throw new ActionError('No change to save.', 409);

		let casesReturned = 0;
		for (const storeId of removed) {
			const cases = await tx`
				DELETE FROM case_assignments WHERE store_id = ${storeId} AND contact_id = ${user.contact_id}
				RETURNING sfdc_case_id
			`;
			casesReturned += cases.length;
			await tx`DELETE FROM store_assistants WHERE store_id = ${storeId} AND contact_id = ${user.contact_id}`;
		}
		// Admin staff are not customer users, and created_by only accepts a users id: the audit row names the actor.
		for (const storeId of added) {
			await tx`
				INSERT INTO store_assistants (store_id, contact_id, created_by)
				VALUES (${storeId}, ${user.contact_id}, (SELECT id FROM users WHERE id = ${ctx.actor.userId}))
				ON CONFLICT DO NOTHING
			`;
		}
		await recordAudit(
			{
				actor: ctx.actor,
				action: 'user.assistant_stores',
				targetType: 'user',
				targetId: userId,
				targetAccountId: accountId,
				outcome: 'success',
				reason: why,
				ip: ctx.ip,
				metadata: { targetEmail: user.email, added, removed, casesReturned }
			},
			tx
		);
		const returned = casesReturned
			? ` ${casesReturned} case${casesReturned === 1 ? '' : 's'} returned to the point of contact.`
			: '';
		return { message: `Stores updated for ${user.email}: ${added.length} added, ${removed.length} removed.${returned}` };
	});
}
