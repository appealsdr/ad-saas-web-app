import { describe, it, expect, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/db', () => ({ sql: {} }));
vi.mock('$lib/server/error_log', () => ({ logError: async () => {}, describeError: (e: unknown) => ({ errorMessage: String(e), stack: '' }) }));
vi.mock('$lib/server/admin/audit', () => ({ recordAudit: async () => {} }));
vi.mock('$lib/server/salesforce/client', () => ({ sobjectUpdate: async () => {}, sfdcQuery: async () => ({ records: [] }) }));
vi.mock('$lib/server/salesforce/stores', () => ({ updateSalesforceStore: async () => ({ ok: true }) }));

import { validateStoreMerge, defaultStoreChoices, type StoreMergeSide, type StoreMergeChoices } from '$lib/server/admin/store_merge';

const side = (o: Partial<StoreMergeSide['store']>): StoreMergeSide => ({
	store: {
		id: 'a', account_id: 'acc', name: 'Acme', marketplaces: null, seller_id: null, seller_primary_email: null, store_email: null, business_name: null,
		country: null, description: null, sfdc_store_id: null, spapi_status: 'disconnected', spapi_connected_seller_id: null, spapi_connected_at: null,
		spapi_last_error: null, has_token: false, spn_access_granted: null, point_of_contact_id: null, active_service_contract_id: null, created_at: new Date(), ...o
	},
	counts: { storeDocuments: 0, caseDocuments: 0, chatMessages: 0, contracts: 0, uploadLinks: 0, openFindings: 0 }
});
const choices = (o: Partial<StoreMergeChoices> = {}): StoreMergeChoices => ({ fields: {}, connection: 'survivor', salesforce: true, reason: 'dupe', confirm: 'Acme', ...o });

describe('validateStoreMerge', () => {
	it('accepts a plain merge', () => {
		expect(validateStoreMerge(side({ id: 'a' }), side({ id: 'b', name: 'Acme 2' }), choices()).errors).toEqual([]);
	});
	it('rejects the same store, other accounts and a wrong confirmation', () => {
		expect(validateStoreMerge(side({ id: 'a' }), side({ id: 'a' }), choices()).errors.join()).toMatch(/different stores/);
		expect(validateStoreMerge(side({ id: 'a' }), side({ id: 'b', account_id: 'other' }), choices()).errors.join()).toMatch(/same account/);
		expect(validateStoreMerge(side({ id: 'a' }), side({ id: 'b' }), choices({ confirm: 'nope' })).errors.join()).toMatch(/Type the final store/);
	});
	it('cannot keep a connection the source does not have', () => {
		expect(validateStoreMerge(side({ id: 'a' }), side({ id: 'b' }), choices({ connection: 'source' })).errors.join()).toMatch(/no SP-API connection/);
	});
	it('rejects two stores linked to the same Salesforce store', () => {
		const v = validateStoreMerge(side({ id: 'a', sfdc_store_id: 'a0X000000000001AAA' }), side({ id: 'b', sfdc_store_id: 'a0X000000000001' }), choices());
		expect(v.errors.join()).toMatch(/same Salesforce store/);
	});
	it('warns on different sellers and on skipped Salesforce re-pointing', () => {
		const v = validateStoreMerge(
			side({ id: 'a', seller_id: 'A1', sfdc_store_id: 'a0X000000000001' }), side({ id: 'b', seller_id: 'A2', sfdc_store_id: 'a0X000000000002' }), choices({ salesforce: false })
		);
		expect(v.errors).toEqual([]);
		expect(v.warnings.join(' ')).toMatch(/different seller IDs/);
		expect(v.warnings.join(' ')).toMatch(/Salesforce is not being updated/);
	});
});

describe('defaultStoreChoices', () => {
	it('keeps the connected store\'s connection and fills blanks from the source', () => {
		const d = defaultStoreChoices(side({ id: 'a', spapi_status: 'disconnected' }), side({ id: 'b', spapi_status: 'connected', has_token: true, seller_id: 'A9', sfdc_store_id: 'a0X000000000002' }));
		expect(d.connection).toBe('source');
		expect(d.fields.seller_id).toBe('source');
		expect(d.fields.name).toBe('survivor');
		expect(d.salesforce).toBe(true);
	});
});
