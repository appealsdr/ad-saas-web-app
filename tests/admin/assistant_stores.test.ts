import { describe, expect, it } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount, makeStaff, makeStore, makeUser, uniq } from '../setup/db';
import { listAssistantStores, setAssistantStores } from '$lib/server/admin/assistant_stores';

const d = describe.skipIf(!hasDb);
const ctx = { actor: { userId: null as string | null, ref: 'tester@example.test', role: 'platform_admin' } };

async function setup() {
	const account = await makeAccount({ name: `Assist ${uniq()}` });
	const user = await makeUser({ accountId: account.id });
	await sql`UPDATE users SET role = 'assistant' WHERE id = ${user.id}`;
	const [contact] = await sql<{ id: string }[]>`
		INSERT INTO account_contacts (account_id, user_id, last_name, email)
		VALUES (${account.id}, ${user.id}, 'Helper', ${user.email}) RETURNING id`;
	const a = await makeStore(account.id, 'A');
	const b = await makeStore(account.id, 'B');
	return { account, user, contactId: contact.id, a, b };
}

d('admin: assistant stores', () => {
	it('moves an assistant to another store, returning their cases there to the point of contact', async () => {
		const { account, user, contactId, a, b } = await setup();
		await setAssistantStores(ctx, account.id, user.id, [a], 'attach first store');
		await sql`INSERT INTO case_assignments (sfdc_case_id, store_id, contact_id) VALUES (${'500' + uniq()}, ${a}, ${contactId})`;
		expect((await listAssistantStores(account.id)).attached[user.id]).toEqual({ [a]: 1 });

		const r = await setAssistantStores(ctx, account.id, user.id, [b], 'moving to store B');
		expect(r.message).toContain('1 case returned');
		expect((await listAssistantStores(account.id)).attached[user.id]).toEqual({ [b]: 0 });
		expect(await sql`SELECT 1 FROM case_assignments WHERE contact_id = ${contactId}`).toHaveLength(0);
		const audit = await sql`SELECT 1 FROM admin_audit_events WHERE target_id = ${user.id} AND action = 'user.assistant_stores'`;
		expect(audit).toHaveLength(2);
	});

	it('works for a signed-in staff member who is not a customer user', async () => {
		const { account, user, a } = await setup();
		const staff = await makeStaff('platform_admin');
		const [{ id }] = await sql<{ id: string }[]>`SELECT gen_random_uuid() AS id`;
		for (const userId of [staff.id, id]) {
			await setAssistantStores({ actor: { ...ctx.actor, userId } }, account.id, user.id, [a], 'staff attaches');
			await setAssistantStores(ctx, account.id, user.id, [], 'reset for next actor');
		}
	});

	it('rejects a store or user of another account, a non-assistant and a missing reason', async () => {
		const one = await setup();
		const two = await setup();
		await expect(setAssistantStores(ctx, one.account.id, one.user.id, [two.a], 'wrong account')).rejects.toThrow('Store not found');
		await expect(setAssistantStores(ctx, one.account.id, two.user.id, [one.a], 'wrong account')).rejects.toThrow('Assistant not found');
		const member = await makeUser({ accountId: one.account.id });
		await expect(setAssistantStores(ctx, one.account.id, member.id, [one.a], 'not an assistant')).rejects.toThrow('Assistant not found');
		await expect(setAssistantStores(ctx, one.account.id, one.user.id, [one.a], '')).rejects.toThrow('reason');
		expect((await listAssistantStores(one.account.id)).attached).toEqual({});
	});
});
