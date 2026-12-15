/**
 * POST /api/cases/export: tenant isolation and errors. Real database when TEST_PG_URL is
 * set (stores and saved views of two accounts), stubbed Salesforce that, like the real
 * query, only returns Cases whose Store__c is in the store ids it is asked for.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ listCases: vi.fn() }));
vi.mock('$lib/server/salesforce', () => ({ listCasesForStores: m.listCases, getCaseSteps: async () => new Map() }));
vi.mock('$lib/server/error_log', () => ({ logError: async () => {}, describeError: () => ({ errorMessage: 'x', stack: '' }) }));

import { hasDb, makeAccount, makeUser, uniq } from '../setup/db';
import { sql } from '$lib/server/db';
import { POST } from '../../src/routes/api/cases/export/+server';

const CASE_A1 = '500Hn00000AaA01IAV';
const CASE_A2 = '500Hn00000AaA02IAV';
const CASE_B1 = '500Hn00000BbB01IAV';

type Body = Record<string, unknown>;
const call = (user: unknown, body: Body) =>
	(POST as any)({
		locals: { user },
		request: new Request('http://x/api/cases/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
	}).then(
		(r: Response) => r,
		(e: { status: number; body?: { message: string } }) => ({ status: e.status, message: e.body?.message })
	);

describe.skipIf(!hasDb)('POST /api/cases/export', () => {
	let userA = { id: '' };
	let userB = { id: '' };
	let viewA = '', viewB = '';
	let sfA = '', sfB = '';

	beforeAll(async () => {
		const mk = async () => {
			const account = await makeAccount();
			const u = await makeUser({ accountId: account.id });
			const sf = `a0S${uniq()}${uniq()}`.slice(0, 18);
			await sql`INSERT INTO stores (account_id, name, sfdc_store_id) VALUES (${account.id}, ${'Store ' + uniq()}, ${sf})`;
			const [v] = await sql<{ id: string }[]>`
				INSERT INTO case_views (account_id, created_by, name, scope, record_types, statuses, columns, layout)
				VALUES (${account.id}, ${u.id}, 'Mine', 'personal', '{}', '{}', '{number,status}', 'table') RETURNING id`;
			return { user: { id: u.id }, sf, view: v.id };
		};
		const a = await mk();
		const b = await mk();
		[userA, sfA, viewA] = [a.user, a.sf, a.view];
		[userB, sfB, viewB] = [b.user, b.sf, b.view];
	});

	beforeEach(() => {
		const all = [
			{ Id: CASE_A1, CaseNumber: '00000001', Subject: 'A open', Status: 'New', sfdcStoreId: sfA },
			{ Id: CASE_A2, CaseNumber: '00000002', Subject: 'A closed', Status: 'Closed', isClosed: true, ClosedDate: '2026-12-04T15:00:00Z', sfdcStoreId: sfA },
			{ Id: CASE_B1, CaseNumber: '00000003', Subject: 'B open', Status: 'New', sfdcStoreId: sfB }
		].map((c) => ({ Priority: null, CreatedDate: '2026-12-01T00:00:00Z', LastModifiedDate: '2026-12-02T00:00:00Z', recordTypeName: 'Violation', orderId: null, asin: null, ...c }));
		m.listCases.mockReset();
		m.listCases.mockImplementation(async (storeIds: string[]) => ({ ok: true, cases: all.filter((c) => storeIds.includes(c.sfdcStoreId)) }));
	});

	const csv = { format: 'csv', list: 'v=open', columns: ['number', 'subject'] };

	it('needs a signed-in user with an account', async () => {
		expect((await call(null, csv)).status).toBe(401);
		const loner = await makeUser({ accountId: null });
		expect((await call({ id: loner.id }, csv)).status).toBe(403);
		expect(m.listCases).not.toHaveBeenCalled();
	});

	it('asks Salesforce only for the user\'s own stores and exports only their cases', async () => {
		const res = (await call(userA, csv)) as Response;
		expect(res.status).toBe(200);
		expect(m.listCases).toHaveBeenCalledTimes(1);
		expect(m.listCases.mock.calls[0][0]).toEqual([sfA]);
		const text = await res.text();
		expect(text).toContain('A open');
		expect(text).not.toContain('B open');
		expect(text).not.toContain('A closed'); // not in the Open view
		expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
		expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="cases-open-\d{4}-\d{2}-\d{2}\.csv"$/);
		expect(res.headers.get('cache-control')).toBe('no-store');
	});

	it('ignores ticked ids from another account', async () => {
		const res = (await call(userA, { ...csv, ids: [CASE_B1, CASE_A1, CASE_A2] })) as Response;
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain('A open');
		expect(text).not.toContain('B open');
		expect(res.headers.get('x-export-count')).toBe('1');

		const onlyForeign = await call(userA, { ...csv, ids: [CASE_B1] });
		expect(onlyForeign.status).toBe(422);
	});

	it('uses only views the user can see', async () => {
		expect((await call(userA, { ...csv, list: `v=${viewA}` })).status).toBe(200);
		expect((await call(userA, { ...csv, list: `v=${viewB}` })).status).toBe(404);
		expect((await call(userB, { ...csv, list: `v=${viewA}` })).status).toBe(404);
	});

	it('writes Excel and PDF files', async () => {
		const xlsx = (await call(userA, { ...csv, format: 'xlsx' })) as Response;
		expect(xlsx.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
		expect(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString()).toBe('PK');
		const pdf = (await call(userA, { ...csv, format: 'pdf', timeZone: 'America/New_York' })) as Response;
		expect(pdf.headers.get('content-type')).toBe('application/pdf');
		expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe('%PDF-');
	});

	it('narrows to the Opened / Closed dates on the server, still only within the account', async () => {
		const both = { ...csv, list: `v=${viewA}` };
		const opened = (await call(userA, { ...both, dates: { opened: { from: '2026-12-01', to: '2026-12-01' } }, timeZone: 'UTC' })) as Response;
		expect(opened.headers.get('x-export-count')).toBe('2');

		const closed = (await call(userA, { ...both, dates: { closed: { from: '2026-12-04', to: null } } })) as Response;
		expect(closed.status).toBe(200);
		expect(closed.headers.get('x-export-count')).toBe('1');
		const text = await closed.text();
		expect(text).toContain('A closed');
		expect(text).not.toContain('A open'); // no closed date
		expect(text).not.toContain('B open');

		// Dec 1 00:00 UTC is still Nov 30 in New York: the days are the user's.
		const ny = await call(userA, { ...both, dates: { opened: { from: '2026-12-01', to: null } }, timeZone: 'America/New_York' });
		expect(ny.status).toBe(422);

		const ticked = (await call(userA, { ...both, ids: [CASE_A1, CASE_A2, CASE_B1], dates: { closed: { from: null, to: '2026-12-31' } } })) as Response;
		expect(ticked.headers.get('x-export-count')).toBe('1');
		expect(await ticked.text()).not.toContain('B open');
	});

	it('puts the dates in the report details', async () => {
		const res = (await call(userA, { ...csv, list: `v=${viewA}`, format: 'xlsx', dates: { opened: { from: '2026-11-01', to: '2026-12-31' } } })) as Response;
		const { unzipSync, strFromU8 } = await import('fflate');
		const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
		const shared = strFromU8(files['xl/sharedStrings.xml']);
		expect(shared).toContain('Nov 1, 2026 – Dec 31, 2026');
		expect(shared).toContain('2 of 2 cases in the view');
	});

	it('rejects bad input and reports a Salesforce failure', async () => {
		expect((await call(userA, { ...csv, format: 'exe' })).status).toBe(422);
		expect((await call(userA, { ...csv, ids: ["' OR Id != '"] })).status).toBe(422);
		expect((await call(userA, { ...csv, dates: { opened: { from: '2026-12-31', to: '2026-01-01' } } })).status).toBe(422);
		expect((await call(userA, { ...csv, dates: { closed: { from: "2026-01-01' OR 1=1" } } })).status).toBe(422);
		m.listCases.mockResolvedValueOnce({ ok: false, error: 'down' });
		expect((await call(userA, csv)).status).toBe(502);
	});
});
