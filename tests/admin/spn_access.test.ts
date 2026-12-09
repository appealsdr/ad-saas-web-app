import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ updates: [] as { object: string; id: string; body: Record<string, unknown> }[], failOn: null as string | null }));
vi.mock('$lib/server/salesforce/client', async () => ({
	...(await vi.importActual<object>('$lib/server/salesforce/client')),
	sobjectUpdate: vi.fn(async (object: string, id: string, body: Record<string, unknown>) => {
		if (m.failOn && m.failOn in body) throw new Error('INVALID_FIELD');
		m.updates.push({ object, id, body });
	})
}));

import { sql } from '$lib/server/db';
import { hasDb, makeAccount, makeStore, makeUser, uniq } from '../setup/db';
import { listAccounts, parseAccountListQuery } from '$lib/server/admin/accounts';
import { syncStoreAccessToSalesforce } from '$lib/server/salesforce/store-access';
import { SPN_CONFIG } from '$lib/spn-config';
import { actions, load } from '../../src/routes/(app)/stores/[id]/spn/+page.server';

describe('SPN video setting', () => {
	it('is empty or points to a video that exists in static/videos/spn', () => {
		const path = SPN_CONFIG.videoPath;
		if (!path) return;
		expect(path).toMatch(/^\/videos\/spn\/[^/]+\.(mp4|webm)$/);
		expect(existsSync(`static${path}`), `static${path} is missing`).toBe(true);
	});
});

describe.skipIf(!hasDb)('SPN access on a store', () => {
	beforeEach(() => Object.assign(m, { updates: [], failOn: null }));

	async function setup() {
		const account = await makeAccount({ name: `Spn ${uniq()}` });
		const user = await makeUser({ accountId: account.id, role: 'member' });
		const storeId = await makeStore(account.id);
		const sfId = 'a0S' + uniq();
		await sql`UPDATE stores SET sfdc_store_id = ${sfId} WHERE id = ${storeId}`;
		return { account, user, storeId, sfId };
	}
	type T = Awaited<ReturnType<typeof setup>>;
	const event = (t: T, form: Record<string, string> = {}, userId = t.user.id) => {
		const body = new FormData();
		for (const [k, v] of Object.entries(form)) body.set(k, v);
		return { params: { id: t.storeId }, locals: { user: { id: userId } }, request: new Request('http://app.test', { method: 'POST', body }) } as never;
	};
	const row = async (t: T) => (await sql<any[]>`SELECT * FROM stores WHERE id = ${t.storeId}`)[0];

	it('takes the Seller Central link from SPN_SELLER_CENTRAL_URL when it is an https link', async () => {
		const t = await setup();
		const link = async (value: string) => {
			vi.stubEnv('SPN_SELLER_CENTRAL_URL', value);
			return ((await load(event(t))) as { sellerUrl: string }).sellerUrl;
		};
		expect(await link(' https://sellercentral.amazon.com/spn ')).toBe('https://sellercentral.amazon.com/spn');
		expect(await link('')).toBe(SPN_CONFIG.sellerCentralUrl);
		expect(await link('javascript:alert(1)')).toBe(SPN_CONFIG.sellerCentralUrl);
		vi.unstubAllEnvs();
	});

	it('is recorded only once the client confirms, and sent to Salesforce', async () => {
		const t = await setup();
		expect(await load(event(t))).toMatchObject({ granted: false, videoPath: SPN_CONFIG.videoPath });
		expect(await actions.confirm(event(t))).toMatchObject({ status: 400 });
		expect((await row(t)).spn_access_granted).toBeNull();

		await actions.confirm(event(t, { completed: 'on' }));
		const first = await row(t);
		expect(first).toMatchObject({ spn_access_granted: true, spn_access_updated_by: t.user.id, spapi_status: 'disconnected' });
		// SP-API was never connected, so only the SPN fields are written.
		expect(m.updates).toEqual([{ object: 'Store__c', id: t.sfId, body: { SPN_Access_Granted__c: true, SPN_Access_Granted_At__c: first.spn_access_updated_at.toISOString(), SPN_Access_Confirmed_By__c: t.user.email } }]);

		await actions.confirm(event(t, { completed: 'on' }));
		expect((await row(t)).spn_access_updated_at).toEqual(first.spn_access_updated_at);
	});

	it('can be withdrawn', async () => {
		const t = await setup();
		await actions.confirm(event(t, { completed: 'on' }));
		m.updates = [];
		await actions.revoke(event(t));
		expect((await row(t)).spn_access_granted).toBe(false);
		expect(m.updates[0].body).toEqual({ SPN_Access_Granted__c: false, SPN_Access_Granted_At__c: null, SPN_Access_Confirmed_By__c: null });
	});

	it('is hidden from other accounts', async () => {
		const t = await setup();
		const other = await setup();
		await expect(load(event(t, {}, other.user.id))).rejects.toMatchObject({ status: 404 });
		await expect(actions.confirm(event(t, { completed: 'on' }, other.user.id))).rejects.toMatchObject({ status: 404 });
		expect((await row(t)).spn_access_granted).toBeNull();
	});

	it('writes both grants separately, so one missing field does not lose the other', async () => {
		const t = await setup();
		await sql`UPDATE stores SET spapi_status = 'connected', spapi_connected_at = now(), spn_access_granted = true, spn_access_updated_at = now() WHERE id = ${t.storeId}`;
		m.failOn = 'SP_API_Access_Granted__c';
		await expect(syncStoreAccessToSalesforce(t.storeId)).resolves.toBeUndefined();
		expect(m.updates.map((u) => u.body.SPN_Access_Granted__c)).toEqual([true]);
		m.failOn = null;
		m.updates = [];
		await syncStoreAccessToSalesforce(t.storeId);
		expect(m.updates[0].body.SP_API_Access_Granted__c).toBe(true);
	});

	it('can be filtered and counted in the admin accounts list', async () => {
		const t = await setup();
		const find = async (spn: string) => (await listAccounts(parseAccountListQuery(new URLSearchParams({ q: t.account.name, spn })))).rows;
		expect(await find('granted')).toHaveLength(0);
		await actions.confirm(event(t, { completed: 'on' }));
		expect(await find('granted')).toMatchObject([{ spn_granted_count: 1 }]);
		expect(await find('not_granted')).toHaveLength(0);
	});
});
