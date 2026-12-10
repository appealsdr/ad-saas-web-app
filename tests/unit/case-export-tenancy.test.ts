/**
 * Tenant check of POST /api/cases/export without a database: an in-memory stand-in for the
 * three queries it runs (user → account, the account's stores, the visible saved views),
 * and a Salesforce stub that only returns Cases of the store ids it is asked for. The same
 * route is tested against a real database in case-export-endpoint.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => {
	const users: Record<string, string | null> = { 'user-a': 'acct-a', 'user-b': 'acct-b' };
	const stores = [
		{ id: 'store-a', name: 'Store A', sfdc_store_id: 'a0SAAAAAAAAAAAAAAA', account_id: 'acct-a' },
		{ id: 'store-b', name: 'Store B', sfdc_store_id: 'a0SBBBBBBBBBBBBBBB', account_id: 'acct-b' }
	];
	const views = [
		{ id: 'view-b', account_id: 'acct-b', created_by: 'user-b', name: 'B only', scope: 'personal', record_types: [], statuses: [], columns: ['number'], layout: 'table' }
	];
	const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
		const q = strings.join('?');
		if (q.includes('FROM users')) return users[values[0] as string] === undefined ? [] : [{ account_id: users[values[0] as string] }];
		if (q.includes('FROM stores')) return stores.filter((s) => s.account_id === values[0]);
		if (q.includes('FROM case_views')) return views.filter((v) => v.account_id === values[0] && (v.scope === 'shared' || v.created_by === values[1]));
		throw new Error(`unexpected query: ${q}`);
	};
	return { sql };
});
const sf = vi.hoisted(() => ({ listCases: vi.fn() }));

vi.mock('$lib/server/db', () => ({ sql: db.sql }));
vi.mock('$lib/server/salesforce', () => ({ listCasesForStores: sf.listCases }));
vi.mock('$lib/server/error_log', () => ({ logError: async () => {}, describeError: () => ({ errorMessage: 'x', stack: '' }) }));

import { POST } from '../../src/routes/api/cases/export/+server';

const CASES = [
	{ Id: '500AAAAAAAAAAAA001', CaseNumber: '00000001', Subject: 'Case of A', sfdcStoreId: 'a0SAAAAAAAAAAAAAAA' },
	{ Id: '500BBBBBBBBBBBB001', CaseNumber: '00000002', Subject: 'Case of B', sfdcStoreId: 'a0SBBBBBBBBBBBBBBB' }
].map((c) => ({ Status: 'New', Priority: null, CreatedDate: '2026-12-01T00:00:00Z', LastModifiedDate: '2026-12-01T00:00:00Z', recordTypeName: null, orderId: null, asin: null, ...c }));

const exportAs = (userId: string, body: Record<string, unknown>) =>
	(POST as any)({
		locals: { user: { id: userId } },
		request: new Request('http://x/api/cases/export', { method: 'POST', body: JSON.stringify({ format: 'csv', list: 'v=open', columns: ['number', 'subject'], ...body }) })
	}).then(
		(r: Response) => r,
		(e: { status: number }) => ({ status: e.status }) as Response
	);

describe('cases export tenant check', () => {
	beforeEach(() => {
		sf.listCases.mockReset();
		sf.listCases.mockImplementation(async (ids: string[]) => ({ ok: true, cases: CASES.filter((c) => ids.includes(c.sfdcStoreId)) }));
	});

	it('queries Salesforce only for the account\'s stores', async () => {
		const res = await exportAs('user-a', {});
		expect(sf.listCases.mock.calls).toEqual([[['a0SAAAAAAAAAAAAAAA'], { userId: 'user-a', accountId: 'acct-a' }]]);
		const text = await res.text();
		expect(text).toContain('Case of A');
		expect(text).not.toContain('Case of B');
	});

	it('never exports another account\'s case, even when its id is sent', async () => {
		expect((await exportAs('user-a', { ids: ['500BBBBBBBBBBBB001'] })).status).toBe(422);
		const mixed = await exportAs('user-a', { ids: ['500BBBBBBBBBBBB001', '500AAAAAAAAAAAA001'] });
		const text = await mixed.text();
		expect(text).toContain('Case of A');
		expect(text).not.toContain('Case of B');
	});

	it('uses the list\'s status labels and its Detailed status filter', async () => {
		const text = await (await exportAs('user-a', { columns: ['number', 'status'] })).text();
		expect(text).toContain('00000001,Open\r\n');
		expect((await exportAs('user-a', { list: 'v=open&sfstatus=Waiting on Client' })).status).toBe(422);
		expect((await exportAs('user-a', { list: 'v=open&sfstatus=new' })).status).toBe(200);
	});

	it('applies date ranges only to the account\'s cases, on the server\'s own copy', async () => {
		// B's case is closed in range; A's is opened in range. A never gets B's, whatever the dates.
		sf.listCases.mockImplementation(async (ids: string[]) => ({
			ok: true,
			cases: CASES.map((c) => (c.sfdcStoreId === 'a0SBBBBBBBBBBBBBBB' ? { ...c, Status: 'Closed', isClosed: true, ClosedDate: '2026-12-05T12:00:00Z' } : c))
				.filter((c) => ids.includes(c.sfdcStoreId))
		}));
		const opened = await exportAs('user-a', { list: 'v=open&status=open,closed', dates: { opened: { from: '2026-12-01', to: '2026-12-01' } } });
		expect(opened.headers.get('x-export-count')).toBe('1');
		expect(await opened.text()).toContain('Case of A');

		const closed = { closed: { from: '2026-12-01', to: '2026-12-31' } };
		expect((await exportAs('user-a', { list: 'v=open&status=open,closed', dates: closed })).status).toBe(422);
		expect((await exportAs('user-a', { list: 'v=open&status=open,closed', ids: ['500BBBBBBBBBBBB001'], dates: closed })).status).toBe(422);
		const own = await exportAs('user-b', { list: 'v=closed', dates: closed });
		expect(await own.text()).toContain('Case of B');
	});

	it('never uses another account\'s view', async () => {
		expect((await exportAs('user-a', { list: 'v=view-b' })).status).toBe(404);
		expect((await exportAs('user-b', { list: 'v=view-b' })).status).toBe(200);
	});
});
