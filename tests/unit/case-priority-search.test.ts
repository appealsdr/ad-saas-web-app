/** Case title from Subject__c, field + text search, client priority, and the Subject__c-less org fallback. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
	query: vi.fn(),
	update: vi.fn(),
	describe: vi.fn()
}));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$lib/server/db', () => ({ sql: vi.fn(async () => []) }));
vi.mock('$lib/server/error_log', () => ({ logError: vi.fn(async () => {}), describeError: () => ({ errorMessage: 'x', stack: '' }) }));
vi.mock('$lib/server/salesforce/config', () => ({ getSalesforceConfig: () => ({ apiVersion: 'v60.0' }) }));
vi.mock('$lib/server/salesforce/client', async (original) => ({
	...(await original<typeof import('../../src/lib/server/salesforce/client')>()),
	sfdcQuery: m.query,
	sobjectUpdate: m.update,
	sfdcFetch: m.describe
}));

import { caseListHref, caseTitle, filterByPriority, filterIssues, parsePriorities } from '../../src/lib/cases/case-list';
import { SalesforceApiError } from '../../src/lib/server/salesforce/client';
import { fetchCase } from '../../src/lib/server/salesforce/cases';
import { casePriorityOptions, setCasePriority } from '../../src/lib/server/salesforce/case-priority';
import { matchCaseText } from '../../src/lib/server/cases/case-search';
import { assistantRouteGuard } from '../../src/lib/server/assistants/guard';

const CASE = '500000000000001';
const OTHER = '500000000000002';

beforeEach(() => {
	m.query.mockReset();
	m.update.mockReset();
	m.describe.mockResolvedValue({
		fields: [{ name: 'Priority', type: 'picklist', updateable: true, picklistValues: [{ value: 'High' }, { value: 'Low' }, { value: 'Old', active: false }] }]
	});
});

describe('case title and search', () => {
	const rows = [
		{ Id: CASE, CaseNumber: '1', Subject: 'Service', customSubject: 'Hijacked listing', storeName: 'Acme', Status: 'New', Priority: 'High', asin: 'B0ABC' },
		{ Id: OTHER, CaseNumber: '2', Subject: 'Claim', customSubject: ' ', storeName: 'Beta', Status: 'New', Priority: 'Low', asin: null }
	];
	const find = (q: string, also?: Set<string>) => filterIssues(rows, 'all', q, also).map((r) => r.CaseNumber);

	it('prefers Subject__c and falls back to Subject', () => {
		expect(rows.map(caseTitle)).toEqual(['Hijacked listing', 'Claim']);
	});

	it('searches the case fields and includes what the server matched', () => {
		expect(find('hijack')).toEqual(['1']);
		expect(find('b0abc')).toEqual(['1']);
		expect(find('high')).toEqual(['1']);
		expect(find('invoice')).toEqual([]);
		expect(find('invoice', new Set([OTHER]))).toEqual(['2']);
	});

	it('matches descriptions and messages of the given cases only', async () => {
		m.query.mockImplementation(async (soql: string) => ({
			records: /FROM Case_Message__c/.test(soql)
				? [{ Case__c: OTHER, Message_Body__c: '<p>Please send the <b>Invoice</b></p>' }]
				: [{ Id: CASE, Description: 'Suspended account' }],
			done: true
		}));
		expect([...(await matchCaseText('u1', 'a1', [CASE, OTHER], 'invoice'))]).toEqual([OTHER]);
		expect([...(await matchCaseText('u1', 'a1', [CASE, OTHER], 'suspended'))]).toEqual([CASE]);
		expect(m.query).toHaveBeenCalledTimes(2); // read once, then served from memory
		expect([...(await matchCaseText('u1', 'a1', [CASE], 'invoice'))]).toEqual([]);
	});

	it('still loads a case in an org without Subject__c', async () => {
		m.query.mockImplementation(async (soql: string) => {
			if (soql.includes('Subject__c')) throw new SalesforceApiError('No such column', 400, 'INVALID_FIELD');
			return { records: [{ Id: CASE, CaseNumber: '1', Subject: 'Claim', Status: 'New' }], done: true };
		});
		const res = await fetchCase(CASE);
		expect(res.ok && caseTitle(res.record)).toBe('Claim');
	});
});

describe('client priority', () => {
	it('offers the active picklist values and saves one of them', async () => {
		expect(await casePriorityOptions()).toEqual(['High', 'Low']);
		m.query.mockResolvedValue({ records: [{ IsClosed: false }] });
		expect(await setCasePriority(CASE, 'High')).toEqual({ ok: true });
		expect(m.update).toHaveBeenCalledWith('Case', CASE, { Priority: 'High' });
	});

	it('refuses a value outside the list and a closed case', async () => {
		expect(await setCasePriority(CASE, 'Urgent')).toMatchObject({ ok: false, status: 400 });
		m.query.mockResolvedValue({ records: [{ IsClosed: true }] });
		expect(await setCasePriority(CASE, 'High')).toMatchObject({ ok: false, status: 409 });
		expect(m.update).not.toHaveBeenCalled();
	});

	it('lets an assistant set it on the case page', () => {
		expect(assistantRouteGuard('/stores/s1/issues/c1', 'POST', '?/set_priority').allow).toBe(true);
	});
});

describe('priority filter', () => {
	const rows = [{ Priority: 'High' }, { Priority: 'Low' }, { Priority: null }];

	it('keeps the chosen priorities and carries them in the URL', () => {
		expect(filterByPriority(rows, [])).toHaveLength(3);
		expect(filterByPriority(rows, ['high', 'Low'])).toEqual(rows.slice(0, 2));
		const href = caseListHref({ view: 'table', query: '', priorities: ['High', 'Low'] });
		expect(parsePriorities(new URL(href, 'http://x').searchParams.get('priority'))).toEqual(['High', 'Low']);
	});
});
