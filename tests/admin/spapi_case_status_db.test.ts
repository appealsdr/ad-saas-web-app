import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount, uniq } from '../setup/db';

const sf = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], queries: [] as string[], fail: false }));
vi.mock('$lib/server/salesforce/client', () => ({
	sfdcQuery: async (q: string) => { sf.queries.push(q); if (sf.fail) throw new Error('INVALID_SESSION_ID'); return { records: sf.rows }; },
	sobjectUpdate: async () => { throw new Error('read-back must never write'); },
	sobjectCreate: async () => { throw new Error('read-back must never write'); },
	sobjectUpsert: async () => { throw new Error('read-back must never write'); },
	SalesforceApiError: class extends Error {}
}));
import { refreshCaseStatuses } from '$lib/server/amazon_monitor/case-status';
import { issueDetail, issueOverview } from '$lib/server/amazon_monitor/issue-admin';

const d = describe.skipIf(!hasDb);

d('case status read-back (db, Salesforce mocked)', () => {
	let storeId = '';
	let n = 0;
	const make = async (caseId: string, status = 'review') => (await sql<{ id: string }[]>`
		INSERT INTO spapi_issue_findings (store_id, issue_type, subject_key, severity, confidence, status, title, evidence, sources, sfdc_case_id)
		VALUES (${storeId}, 'ODR', ${`US:cs${++n}`}, 'high', 'high', ${status}, 'ODR', ${sql.json({ items: [] })}, ${['REPORT_SELLER_PERFORMANCE']}, ${caseId}) RETURNING id`)[0].id;
	const events = async (id: string) => (await sql<{ reason: { rule: string } }[]>`SELECT reason FROM spapi_issue_events WHERE finding_id = ${id} ORDER BY occurred_at, id`).map((e) => e.reason.rule);

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: `001CST${uniq()}` });
		storeId = (await sql<{ id: string }[]>`INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status) VALUES (${acct.id}, 'Status Store', 'US', 'A1CST', 'connected') RETURNING id`)[0].id;
	});
	beforeEach(() => { sf.rows = []; sf.queries = []; sf.fail = false; });

	it('stores the status, then writes events only when something changes, and flags a closed Case', async () => {
		const caseId = `500${uniq()}`.slice(0, 18);
		const id = await make(caseId);
		sf.rows = [{ Id: caseId, Status: 'New', IsClosed: false, LastModifiedDate: '2026-12-01T10:00:00Z', Owner: { Name: 'Ann' } }];
		let r = await refreshCaseStatuses({ onlyIds: [id], limit: 5 });
		expect(r).toMatchObject({ read: 1, changed: 0, errors: 0 });
		expect(await events(id)).toEqual([]); // baseline only
		sf.rows = [{ Id: caseId, Status: 'Working', IsClosed: false, Owner: { Name: 'Ann' } }];
		await refreshCaseStatuses({ onlyIds: [id], limit: 5 });
		sf.rows = [{ Id: caseId, Status: 'Closed', IsClosed: true, ClosedDate: '2026-12-02T10:00:00Z', Owner: { Name: 'Ann' } }];
		await refreshCaseStatuses({ onlyIds: [id], limit: 5 });
		await refreshCaseStatuses({ onlyIds: [id], limit: 5 }); // same again: nothing new
		expect(await events(id)).toEqual(['case_status_changed', 'case_closed', 'case_closed_issue_active']);
		const detail = await issueDetail(id);
		expect(detail?.issue).toMatchObject({ sf_case_status: 'Closed', sf_case_closed: true, sf_case_owner: 'Ann' });
		expect((await issueOverview()).closedButActive).toBeGreaterThanOrEqual(1);
		expect(sf.queries.every((q) => q.startsWith('SELECT') && !/UPDATE|DELETE/i.test(q))).toBe(true);
	});

	it('only reads Cases that are due, and skips resolved issues whose Case is closed', async () => {
		const caseId = `500${uniq()}`.slice(0, 18);
		const id = await make(caseId);
		sf.rows = [{ Id: caseId, Status: 'New', IsClosed: false }];
		await refreshCaseStatuses({ storeIds: [storeId], limit: 50 });
		const first = sf.queries.length;
		await refreshCaseStatuses({ storeIds: [storeId], limit: 50 }); // checked a moment ago
		expect(sf.queries.length).toBe(first);
		await sql`UPDATE spapi_issue_findings SET status = 'resolved', sf_case_closed = true, sf_status_checked_at = now() - interval '2 hours' WHERE id = ${id}`;
		await refreshCaseStatuses({ onlyIds: undefined, storeIds: [storeId], limit: 50 });
		expect(sf.queries.some((q) => q.includes(caseId))).toBe(sf.queries.slice(0, first).some((q) => q.includes(caseId)));
	});

	it('records a Case that cannot be found, once, and a Salesforce failure without throwing', async () => {
		const caseId = `500${uniq()}`.slice(0, 18);
		const id = await make(caseId);
		sf.rows = [];
		await refreshCaseStatuses({ onlyIds: [id], limit: 5 });
		await refreshCaseStatuses({ onlyIds: [id], limit: 5 });
		expect(await events(id)).toEqual(['case_not_found']);
		sf.fail = true;
		const r = await refreshCaseStatuses({ onlyIds: [id], limit: 5 });
		expect(r.errors).toBe(1);
		expect((await issueDetail(id))?.issue.sf_status_error).toContain('INVALID_SESSION_ID');
	});
});
