import { error, fail, type RequestEvent } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { auditActor, clientIp } from '$lib/server/admin/guard';
import { roleHas } from '$lib/server/admin/permissions';
import { ActionError } from '$lib/server/admin/actions';
import { adminAssignCase } from '$lib/server/admin/case_assign';
import { getCaseAssignee, listAssignableContacts } from '$lib/server/assistants/access';
import { workspace } from '$lib/server/admin/workspace';
import { sql } from '$lib/server/db';
import { fetchCase, listCasesForStores } from '$lib/server/salesforce';
import { salesforceUrl } from '$lib/server/admin/links';
import { isSalesforceId } from '$lib/server/salesforce/soql';

/** The case and its store, only when the case belongs to one of THIS account's stores. */
async function ownCase(event: RequestEvent, accountId: string) {
	const id = event.params.caseId ?? '';
	if (!isSalesforceId(id)) throw error(404, 'Case not found.');
	const stores = await sql<{ id: string; name: string; sfdc_store_id: string | null }[]>`
		SELECT id, name, sfdc_store_id FROM stores WHERE account_id = ${accountId} AND sfdc_store_id IS NOT NULL`;
	// Tenancy: the case must belong to one of THIS account's stores.
	const list = await listCasesForStores(stores.map((s) => s.sfdc_store_id!), { accountId });
	if (!list.ok) throw error(502, `Could not verify the case in Salesforce: ${list.error}`);
	const own = list.cases.find((c) => c.Id === id || c.Id.startsWith(id));
	if (!own) throw error(404, 'Case not found on this account.');
	const full = await fetchCase(own.Id, { accountId });
	if (!full.ok) throw error(502, full.error);
	return { c: full.record, store: stores.find((s) => s.sfdc_store_id === own.sfdcStoreId) };
}

export const load: PageServerLoad = async (event) => {
	const { staff, accountId } = await workspace(event, 'accounts.read');
	const { c, store } = await ownCase(event, accountId);
	const [assignee, contacts] = store
		? await Promise.all([getCaseAssignee(c.Id, store.id), listAssignableContacts(store.id)])
		: [null, []];
	return {
		assignee,
		contacts: contacts.map((p) => ({ contactId: p.contactId, name: p.name, role: p.role })),
		canAssign: roleHas(staff.role, 'users.manage'),
		id: c.Id, number: c.CaseNumber, sfUrl: await salesforceUrl('Case', c.Id),
		store: store ? { id: store.id, name: store.name } : null,
		groups: [
			{ title: 'Case', rows: [
				{ key: 'CaseNumber', label: 'Case number', value: c.CaseNumber, own: 'sf' as const, api: 'Case.CaseNumber', mono: true },
				{ key: 'Subject', label: 'Subject', value: c.Subject ?? '—', own: 'sf' as const, api: 'Case.Subject' },
				{ key: 'Type', label: 'Service', value: c.recordTypeName ?? c.Type ?? '—', own: 'sf' as const, api: 'Case.RecordType.Name' },
				{ key: 'Status', label: 'Status', value: c.Status, own: 'sf' as const, api: 'Case.Status' },
				{ key: 'Priority', label: 'Priority', value: c.Priority ?? '—', own: 'sf' as const, api: 'Case.Priority' },
				{ key: 'Origin', label: 'Origin', value: c.Origin ?? '—', own: 'sf' as const, api: 'Case.Origin' },
				{ key: 'Description', label: 'Description', value: c.Description ?? '—', own: 'sf' as const, api: 'Case.Description' },
				{ key: 'OrderID', label: 'Order ID', value: c.orderId ?? '—', own: 'sf' as const, api: 'Case.Order_ID__c', mono: true },
				{ key: 'ASIN', label: 'ASIN', value: c.asin ?? '—', own: 'sf' as const, api: 'Case.ASIN__c', mono: true },
				{ key: 'Risk', label: 'Estimated revenue at risk', value: c.estimatedRevenueAtRisk == null ? '—' : `$${c.estimatedRevenueAtRisk.toLocaleString()}`, own: 'sf' as const, api: 'Case.Estimated_Revenue_at_Risk__c' }
			] },
			{ title: 'Store', rows: [
				{ key: 'store', label: 'Store', value: store?.name ?? '—', own: 'sys' as const, note: 'from the app' }
			] },
			{ title: 'IDs & system', rows: [
				{ key: 'Id', label: 'Salesforce case', value: c.Id, own: 'local' as const, mono: true },
				{ key: 'CreatedDate', label: 'Opened', value: c.CreatedDate.replace('T', ' ').slice(0, 19) + ' UTC', own: 'sf' as const, api: 'Case.CreatedDate' },
				{ key: 'LastModifiedDate', label: 'Last modified', value: c.LastModifiedDate.replace('T', ' ').slice(0, 19) + ' UTC', own: 'sf' as const, api: 'Case.LastModifiedDate' }
			] }
		]
	};
};

export const actions: Actions = {
	assign_case: async (event) => {
		const { staff, accountId } = await workspace(event, 'users.manage');
		const d = await event.request.formData();
		const get = (k: string) => String(d.get(k) ?? '').trim();
		const { c, store } = await ownCase(event, accountId);
		if (!store) return fail(404, { error: 'This case has no store on this account.' });
		try {
			const r = await adminAssignCase(
				{ actor: auditActor(staff), ip: clientIp(event), origin: event.url.origin },
				{
					accountId, storeId: store.id, caseId: c.Id, caseNumber: c.CaseNumber, subject: c.Subject ?? null,
					contactId: get('contactId'),
					newPerson: {
						firstName: get('firstName'), lastName: get('lastName'), email: get('email'), phone: get('phone'),
						password: String(d.get('password') ?? ''), confirm: String(d.get('confirm') ?? '')
					},
					note: get('note'),
					reason: get('reason')
				}
			);
			return { ok: r.message };
		} catch (e) {
			if (e instanceof ActionError) return fail(e.status, { error: e.message });
			throw e;
		}
	}
};
