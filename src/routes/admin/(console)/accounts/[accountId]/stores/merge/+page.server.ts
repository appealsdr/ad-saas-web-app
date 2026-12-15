import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { workspace } from '$lib/server/admin/workspace';
import { auditActor, clientIp, isUuid } from '$lib/server/admin/guard';
import { roleHas } from '$lib/server/admin/permissions';
import { ActionError } from '$lib/server/admin/actions';
import { listAccountStores } from '$lib/server/admin/accounts';
import { defaultStoreChoices, loadStoreSide, mergeStores, validateStoreMerge, STORE_FIELDS, type StoreField, type StoreMergeChoices } from '$lib/server/admin/store_merge';
import { describeError } from '$lib/server/error_log';

const LABELS: Record<StoreField, string> = {
	name: 'Store name', marketplaces: 'Marketplaces', seller_id: 'Seller ID', seller_primary_email: 'Amazon notification email',
	store_email: 'Store contact email', business_name: 'Legal business name', country: 'Country', description: 'Description'
};

export const load: PageServerLoad = async (event) => {
	const { accountId, staff } = await workspace(event, 'accounts.read');
	const keep = event.url.searchParams.get('keep') ?? '';
	const from = event.url.searchParams.get('from') ?? '';
	const stores = (await listAccountStores(accountId)).map((s) => ({ id: s.id, name: s.name, seller_id: s.seller_id, sfdc_store_id: s.sfdc_store_id, spapi_status: s.spapi_status }));
	const base = { stores, keep, from, canMerge: roleHas(staff.role, 'accounts.update'), error: null as string | null, survivor: null, source: null, defaults: null, fields: [], preview: null };
	if (!isUuid(keep) || !isUuid(from) || keep === from) return base;
	try {
		const [survivor, source] = await Promise.all([loadStoreSide(keep), loadStoreSide(from)]);
		if (!survivor || !source || survivor.store.account_id !== accountId || source.store.account_id !== accountId) {
			return { ...base, error: 'Both stores must exist and belong to this account.' };
		}
		const defaults = defaultStoreChoices(survivor, source);
		return {
			...base, survivor, source, defaults,
			fields: STORE_FIELDS.map((f) => ({ key: f, label: LABELS[f], survivor: survivor.store[f] ?? null, source: source.store[f] ?? null })),
			preview: validateStoreMerge(survivor, source, { ...defaults, confirm: survivor.store.name }).warnings
		};
	} catch (e) {
		const code = (e as { code?: string })?.code;
		const msg = code === '42P01' ? 'The store merge table is missing. Apply migration 052_store_merge.sql, then reload.' : describeError(e).errorMessage;
		return { ...base, error: msg };
	}
};

export const actions: Actions = {
	merge: async (event) => {
		const { staff, accountId } = await workspace(event, 'accounts.update', { freshMfa: true });
		const d = await event.request.formData();
		const keep = String(d.get('keep') ?? '');
		const from = String(d.get('from') ?? '');
		if (!isUuid(keep) || !isUuid(from)) return fail(400, { error: 'Invalid request.' });
		const fields: StoreMergeChoices['fields'] = {};
		for (const f of STORE_FIELDS) fields[f] = d.get(`f_${f}`) === 'source' ? 'source' : 'survivor';
		const choices: StoreMergeChoices = {
			fields,
			connection: d.get('connection') === 'source' ? 'source' : 'survivor',
			salesforce: d.get('salesforce') === 'on',
			reason: String(d.get('reason') ?? ''),
			confirm: String(d.get('confirm') ?? '')
		};
		try {
			return { ok: { keep, ...(await mergeStores({ actor: auditActor(staff), ip: clientIp(event) }, accountId, keep, from, choices)) } };
		} catch (e) {
			if (e instanceof ActionError) return fail(e.status, { error: e.message });
			throw e;
		}
	}
};
