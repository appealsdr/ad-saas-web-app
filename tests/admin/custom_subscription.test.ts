import { beforeEach, describe, expect, it, vi } from 'vitest';

const sf = vi.hoisted(() => ({
	created: [] as Record<string, unknown>[],
	updated: [] as Record<string, unknown>[],
	opp: null as { IsClosed: boolean; IsWon: boolean } | null,
	contracts: [] as { EndDate: string }[],
	otherOpen: false,
	createFails: false,
	down: false,
	n: 0
}));
vi.mock('$lib/server/salesforce/client', async () => {
	const actual = await vi.importActual<typeof import('$lib/server/salesforce/client')>('$lib/server/salesforce/client');
	return {
		...actual,
		sobjectCreate: vi.fn(async (_o: string, body: Record<string, unknown>) => {
			if (sf.createFails) throw new Error('INSUFFICIENT_ACCESS');
			sf.created.push(body);
			sf.opp = { IsClosed: false, IsWon: false };
			return { success: true, id: `006${String(++sf.n).padStart(12, '0')}`, errors: [] };
		}),
		sobjectUpdate: vi.fn(async (_o: string, _id: string, body: Record<string, unknown>) => { sf.updated.push(body); }),
		sfdcQuery: vi.fn(async (soql: string) => {
			if (sf.down) throw new Error('unreachable');
			const ok = (records: unknown[]) => ({ records, done: true, totalSize: records.length });
			if (soql.includes('FROM Account')) return ok([{ OwnerId: '005OWNER00000001', Owner: { IsActive: true } }]);
			if (soql.includes('FROM ServiceContract')) return ok(sf.contracts);
			if (soql.includes('IsClosed = false')) return ok(sf.otherOpen ? [{ Id: '006SALES0000001' }] : []);
			return ok(sf.opp ? [sf.opp] : []);
		})
	};
});

import { sql } from '$lib/server/db';
import { hasDb, makeAccount, makeStore, makeUser, uniq } from '../setup/db';
import { getCustomSubscriptionState, loadCustomSubscriptionState, parseCustomSubscriptionRequest, requestCustomSubscription } from '$lib/server/custom_subscription';

const d = describe.skipIf(!hasDb);
const form = (over: Record<string, unknown> = {}) => parseCustomSubscriptionRequest({ termMonths: 12, needs: 'Weekly appeals', ...over });

async function client() {
	const account = await makeAccount({ name: 'Acme', sfdc: '001' + uniq().padEnd(12, 'A') });
	const user = await makeUser({ accountId: account.id, role: 'owner' });
	await sql`UPDATE users SET sfdc_contact_id = '003CONTACT000001' WHERE id = ${user.id}`;
	return { account, user };
}

describe('request validation', () => {
	it('needs a listed term and a description', () => {
		expect(() => parseCustomSubscriptionRequest(null)).toThrow(/term/);
		expect(() => form({ termMonths: 7 })).toThrow(/term/);
		expect(() => form({ needs: '   ' })).toThrow(/need covered/);
		expect(() => form({ casesPerMonth: -1 })).toThrow(/whole number/);
		expect(form({ casesPerMonth: '' }).casesPerMonth).toBeNull();
	});
});

d('custom subscription request', () => {
	beforeEach(() => { Object.assign(sf, { created: [], updated: [], opp: null, contracts: [], otherOpen: false, createFails: false, down: false }); });

	it('a state that cannot be read hides the box instead of failing the page', async () => {
		const { user } = await client();
		await expect(loadCustomSubscriptionState('not-a-uuid', user.id)).resolves.toBeNull();
	});

	it('creates one Opportunity with the client records, types it Subscription and locks the form', async () => {
		const { account, user } = await client();
		const store = await makeStore(account.id, 'Main store');
		expect(await getCustomSubscriptionState(account.id, user.id)).toEqual({ status: 'available' });
		await requestCustomSubscription(account.id, user, form({ storeId: store }));
		expect(sf.created).toHaveLength(1);
		expect(sf.created[0]).toMatchObject({ ContactId: '003CONTACT000001', OwnerId: '005OWNER00000001', StageName: 'Meeting Booked', Terms__c: 12, LeadSource: 'Website', Type: 'New Business' });
		expect(String(sf.created[0].Name)).toMatch(/^Acme Custom Subscription \d{4}-\d{2}-\d{2}$/);
		expect(String(sf.created[0].Description)).toContain('Store: Main store');
		expect(sf.updated).toEqual([{ Contract_Type__c: 'Subscription' }]);
		expect((await getCustomSubscriptionState(account.id, user.id)).status).toBe('requested');
		await expect(requestCustomSubscription(account.id, user, form())).rejects.toMatchObject({ status: 409 });
		expect(sf.created).toHaveLength(1);
	});

	it('two submits at once create only one Opportunity', async () => {
		const { account, user } = await client();
		const results = await Promise.allSettled([requestCustomSubscription(account.id, user, form()), requestCustomSubscription(account.id, user, form())]);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(sf.created).toHaveLength(1);
	});

	it('unlocks after a lost deal, stays locked after a won one until its contract ends', async () => {
		const { account, user } = await client();
		await requestCustomSubscription(account.id, user, form());
		sf.opp = { IsClosed: true, IsWon: true };
		expect((await getCustomSubscriptionState(account.id, user.id)).status).toBe('agreed');
		sf.contracts = [{ EndDate: '2999-01-01' }];
		expect((await getCustomSubscriptionState(account.id, user.id)).status).toBe('agreed');
		sf.contracts = [{ EndDate: '2000-01-01' }];
		expect((await getCustomSubscriptionState(account.id, user.id)).status).toBe('available');

		await requestCustomSubscription(account.id, user, form());
		sf.opp = { IsClosed: true, IsWon: false };
		expect((await getCustomSubscriptionState(account.id, user.id)).status).toBe('available');
	});

	it('stays locked while Salesforce is unreachable', async () => {
		const { account, user } = await client();
		await requestCustomSubscription(account.id, user, form());
		sf.down = true;
		expect((await getCustomSubscriptionState(account.id, user.id)).status).toBe('requested');
	});

	it('a failed create leaves the form open for another try', async () => {
		const { account, user } = await client();
		sf.createFails = true;
		await expect(requestCustomSubscription(account.id, user, form())).rejects.toMatchObject({ status: 502 });
		sf.createFails = false;
		await requestCustomSubscription(account.id, user, form());
		expect(sf.created).toHaveLength(1);
	});

	it('is locked by a subscription Opportunity that sales opened', async () => {
		const { account, user } = await client();
		sf.otherOpen = true;
		expect(await getCustomSubscriptionState(account.id, user.id)).toEqual({ status: 'requested', requestedAt: null });
		await expect(requestCustomSubscription(account.id, user, form())).rejects.toMatchObject({ status: 409 });
	});

	it('refuses another account’s store and accounts not linked to Salesforce', async () => {
		const { account, user } = await client();
		const other = await client();
		const foreign = await makeStore(other.account.id);
		await expect(requestCustomSubscription(account.id, user, form({ storeId: foreign }))).rejects.toThrow(/not on your account/);
		await sql`UPDATE accounts SET sfdc_account_id = NULL WHERE id = ${account.id}`;
		expect(await getCustomSubscriptionState(account.id, user.id)).toEqual({ status: 'unlinked' });
		expect(sf.created).toHaveLength(0);
	});
});
