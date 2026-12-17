/**
 * Runs the assistant access SQL against a real Postgres (all migrations applied).
 * Skipped unless ASSISTANT_TEST_DATABASE_URL is set, e.g.
 *   ASSISTANT_TEST_DATABASE_URL=postgresql:///asst_test npx vitest run tests/unit/assistant-access.db.test.ts
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import postgres from 'postgres';

const url = process.env.ASSISTANT_TEST_DATABASE_URL;
const db = url ? postgres(url) : (null as unknown as ReturnType<typeof postgres>);
vi.mock('$lib/server/db', () => ({ get sql() { return db; } }));
vi.mock('$lib/server/error_log', () => ({ logError: async () => {}, describeError: () => ({ errorMessage: 'x', stack: '' }) }));
const sfUpdate = vi.fn(async () => {});
vi.mock('$lib/server/salesforce/client', () => ({ sobjectUpdate: sfUpdate, SalesforceApiError: class extends Error {} }));

describe.skipIf(!url)('assistant access (real Postgres)', () => {
	let acc: string, owner: string, asst: string, asst2: string, store: string, store2: string, ownerC: string, asstC: string, asst2C: string;
	beforeAll(async () => {
		[{ id: acc }] = await db`INSERT INTO accounts (name) VALUES ('T') RETURNING id`;
		const mkUser = async (email: string, role: string) =>
			(await db`INSERT INTO users (email, display_name, password_hash, account_id, role, is_active) VALUES (${email}, ${email}, 'x', ${acc}, ${role}, true) RETURNING id`)[0].id as string;
		owner = await mkUser('o@t.test', 'owner');
		asst = await mkUser('a@t.test', 'assistant');
		asst2 = await mkUser('b@t.test', 'assistant');
		const mkC = async (uid: string, email: string, poc = false) =>
			(await db`INSERT INTO account_contacts (account_id, user_id, last_name, email, is_point_of_contact, sfdc_contact_id) VALUES (${acc}, ${uid}, ${email}, ${email}, ${poc}, '003000000000001AAA') RETURNING id`)[0].id as string;
		ownerC = await mkC(owner, 'o@t.test', true);
		asstC = await mkC(asst, 'a@t.test');
		asst2C = await mkC(asst2, 'b@t.test');
		store = (await db`INSERT INTO stores (account_id, name, point_of_contact_id) VALUES (${acc}, 'S1', ${ownerC}) RETURNING id`)[0].id;
		store2 = (await db`INSERT INTO stores (account_id, name, point_of_contact_id) VALUES (${acc}, 'S2', ${ownerC}) RETURNING id`)[0].id;
	});
	afterAll(async () => {
		if (!url) return;
		await db`DELETE FROM accounts WHERE id = ${acc}`.catch(() => {});
		await db.end();
	});

	it('assistants see only attached stores; others see all', async () => {
		const a = await import('../../src/lib/server/assistants/access');
		await a.addStoreAssistant({ storeId: store, accountId: acc, contactId: asstC, actorUserId: owner });
		const visible = async (uid: string) =>
			(await db`SELECT s.id FROM stores s WHERE s.account_id = ${acc} AND ${a.storeVisibleTo(uid)}`).map((r) => r.id);
		expect(await visible(asst)).toEqual([store]);
		expect(await visible(asst2)).toEqual([]);
		expect((await visible(owner)).sort()).toEqual([store, store2].sort());
	});

	it('a case defaults to the store POC, can be assigned, and only the assignee (assistant) may work on it', async () => {
		const a = await import('../../src/lib/server/assistants/access');
		const c = '500000000000001AAA';
		expect((await a.getCaseAssignee(c, store))?.isDefault).toBe(true);
		expect(await a.userMayWorkOnCase(asst, c)).toBe(false);
		expect(await a.userMayWorkOnCase(owner, c)).toBe(true);

		const res = await a.assignCase({ storeId: store, caseId: c, contactId: asstC, actorUserId: owner, accountId: acc });
		expect(res.ok).toBe(true);
		expect(sfUpdate).toHaveBeenCalledWith('Case', c, { Assigned_Contact__c: '003000000000001AAA' });
		expect((await a.getCaseAssignee(c, store))).toMatchObject({ contactId: asstC, isDefault: false });
		expect(await a.userMayWorkOnCase(asst, c)).toBe(true);
		expect(await a.userMayWorkOnCase(asst2, c)).toBe(false);

		// An assistant not attached to the store cannot be assigned.
		const bad = await a.assignCase({ storeId: store, caseId: c, contactId: asst2C, actorUserId: owner, accountId: acc });
		expect(bad.ok).toBe(false);
	});

	it('removing an assistant returns their cases to the point of contact', async () => {
		const a = await import('../../src/lib/server/assistants/access');
		const c = '500000000000001AAA';
		await a.removeStoreAssistant(store, asstC);
		expect(await a.userMayWorkOnCase(asst, c)).toBe(false);
		expect((await a.getCaseAssignee(c, store))).toMatchObject({ contactId: ownerC, isDefault: true });
	});

	it('only offers contacts that can open the store', async () => {
		const a = await import('../../src/lib/server/assistants/access');
		const names = (await a.listAssignableContacts(store2)).map((x) => x.email);
		expect(names).toEqual(['o@t.test']);
	});
});
