import { beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ assigned: vi.fn() }));
vi.mock('$lib/server/salesforce/email', () => ({ sendCaseAssignedEmail: mail.assigned, sendWelcomeSetupLinkEmail: vi.fn(async () => true) }));
vi.mock('$lib/server/salesforce/client', () => ({ sobjectUpdate: vi.fn(), SalesforceApiError: class extends Error {} }));

import { sql } from '$lib/server/db';
import { hasDb, makeAccount, makeStaff, makeStore, makeUser, uniq } from '../setup/db';
import { adminAssignCase } from '$lib/server/admin/case_assign';

const d = describe.skipIf(!hasDb);

async function setup() {
	const account = await makeAccount({ name: `Cases ${uniq()}` });
	const storeId = await makeStore(account.id, 'A');
	const user = await makeUser({ accountId: account.id });
	const [contact] = await sql<{ id: string }[]>`
		INSERT INTO account_contacts (account_id, user_id, last_name, email)
		VALUES (${account.id}, ${user.id}, 'Member', ${user.email}) RETURNING id`;
	const staff = await makeStaff('platform_admin');
	const ctx = { actor: { userId: staff.id, ref: staff.email, role: 'platform_admin' }, origin: 'http://app.test' };
	const input = {
		accountId: account.id, storeId, caseId: '500' + uniq(), caseNumber: '00001', subject: null,
		contactId: contact.id, note: 'please check', reason: 'client asked for it'
	};
	return { account, contactId: contact.id, ctx, input };
}

d('admin: reassign a case', () => {
	beforeEach(() => mail.assigned.mockReset());

	it('assigns to a team member as staff, emails the note and audits it', async () => {
		const { contactId, ctx, input } = await setup();
		await adminAssignCase(ctx, input);
		const [row] = await sql`SELECT contact_id, assigned_by FROM case_assignments WHERE sfdc_case_id = ${input.caseId}`;
		expect(row).toMatchObject({ contact_id: contactId, assigned_by: null });
		expect(mail.assigned).toHaveBeenCalledWith(expect.objectContaining({ note: 'please check' }));
		expect(await sql`SELECT 1 FROM admin_audit_events WHERE target_id = ${input.caseId} AND action = 'case.assign'`).toHaveLength(1);
	});

	it('creates a new assistant, attaches them to the store and assigns the case', async () => {
		const { ctx, input } = await setup();
		const email = `new-${uniq()}@example.test`;
		await adminAssignCase(ctx, {
			...input, contactId: '__new__',
			newPerson: { firstName: 'New', lastName: 'Person', email, phone: '', password: 'Long-enough-1', confirm: 'Long-enough-1' }
		});
		const rows = await sql`
			SELECT u.role FROM case_assignments ca
			JOIN account_contacts ac ON ac.id = ca.contact_id JOIN users u ON u.id = ac.user_id
			JOIN store_assistants sa ON sa.contact_id = ac.id AND sa.store_id = ca.store_id
			WHERE ca.sfdc_case_id = ${input.caseId}`;
		expect(rows).toEqual([{ role: 'assistant' }]);
	});

	it('rejects a person of another account and a missing reason', async () => {
		const one = await setup();
		const two = await setup();
		await expect(adminAssignCase(one.ctx, { ...one.input, contactId: two.contactId })).rejects.toThrow('cannot be assigned');
		await expect(adminAssignCase(one.ctx, { ...one.input, reason: '' })).rejects.toThrow('reason');
		expect(await sql`SELECT 1 FROM case_assignments WHERE sfdc_case_id = ${one.input.caseId}`).toHaveLength(0);
	});
});
