import { describe, it, expect, vi, beforeEach } from 'vitest';

const sfdcQuery = vi.fn();
vi.mock('../../src/lib/server/salesforce/client', () => ({
	sfdcQuery: (...a: unknown[]) => sfdcQuery(...a),
	sobjectCreate: vi.fn(),
	sobjectUpdate: vi.fn(),
	sobjectGet: vi.fn(),
	SalesforceApiError: class SalesforceApiError extends Error {
		status = 400;
		errorCode = 'X';
	}
}));
vi.mock('../../src/lib/server/error_log', () => ({ logError: vi.fn(async () => {}) }));

import {
	SOQL_IN_CHUNK,
	accountStoresSubquery,
	chunk,
	inAccountStores,
	storeInAccount
} from '../../src/lib/server/salesforce/soql';
import {
	listRecentAppMessagesForContexts,
	listRecentCaseMessagesForAccount
} from '../../src/lib/server/salesforce/app-messages';
import { listCasesForAccount } from '../../src/lib/server/salesforce/cases';
import {
	listRequiredFilesForAccountCases,
	listRequiredFilesForAccountStores,
	listRequiredFilesForCases
} from '../../src/lib/server/salesforce/required-files';
import {
	listOnboardingStatusForAccount,
	listOnboardingStatusForCases
} from '../../src/lib/server/salesforce/case-onboarding';

const ACCOUNT = '001000000000001AAA';
const idN = (prefix: string, n: number) => `${prefix}${String(n).padStart(15, '0')}`;

// Salesforce rejects request URLs over ~16 KB; the query travels in the URL, encoded.
const URL_LIMIT = 16 * 1024;
const encodedLength = (soql: string) => encodeURIComponent(soql).length;

const msgRow = (n: number, createdAt: string) => ({
	Id: idN('a02', n),
	Message_Body__c: `m${n}`,
	Sender_Type__c: 'external',
	Sender_Contact__c: null,
	Sender_Contact__r: null,
	CreatedById: null,
	CreatedBy: null,
	CreatedDate: createdAt,
	Reply_To_Message__c: null,
	Message_Read__c: null,
	Case__c: idN('500', n),
	Case__r: { CaseNumber: String(n) }
});

beforeEach(() => {
	sfdcQuery.mockReset();
});

describe('soql account helpers', () => {
	it('chunk splits into groups of at most `size`', () => {
		expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
		expect(chunk([], 2)).toEqual([]);
		expect(chunk(Array.from({ length: 1000 }, (_, i) => i)).every((g) => g.length <= SOQL_IN_CHUNK)).toBe(true);
	});
	it('builds the account-stores subquery and the filters on top of it', () => {
		expect(accountStoresSubquery(ACCOUNT)).toBe(`(SELECT Id FROM Store__c WHERE Account__c = '${ACCOUNT}')`);
		expect(inAccountStores('Store__c', ACCOUNT)).toBe(
			`Store__c IN (SELECT Id FROM Store__c WHERE Account__c = '${ACCOUNT}')`
		);
		expect(storeInAccount('Case__r.Store__r', ACCOUNT)).toBe(`Case__r.Store__r.Account__c = '${ACCOUNT}'`);
	});
	it('refuses anything that is not a Salesforce id, so nothing injectable reaches the query', () => {
		for (const bad of ["001' OR Name != '", '', 'abc', '001000000000001AAA; DROP']) {
			expect(() => accountStoresSubquery(bad)).toThrow(/Invalid Salesforce account Id/);
			expect(() => inAccountStores('Store__c', bad)).toThrow();
			expect(() => storeInAccount('Case__r.Store__r', bad)).toThrow();
		}
	});
});

describe('messages by account', () => {
	it('queries by the Case → Store → Account relationship with no Id list', async () => {
		sfdcQuery.mockResolvedValue({ records: [msgRow(1, '2026-11-20T10:00:00.000Z')] });
		const res = await listRecentCaseMessagesForAccount(ACCOUNT, 6);
		expect(sfdcQuery).toHaveBeenCalledTimes(1);
		const soql = sfdcQuery.mock.calls[0][0] as string;
		expect(soql).toContain(`Case__r.Store__r.Account__c = '${ACCOUNT}'`);
		expect(soql).toContain('ORDER BY CreatedDate DESC');
		expect(soql).toContain('LIMIT 6');
		expect(soql).not.toContain('IN (');
		expect(soql).not.toContain('Message_Read__c = null');
		expect(res.ok && res.messages[0]).toMatchObject({ contextType: 'Case', caseNumber: '1' });
	});
	it('adds the unread filter only when asked', async () => {
		sfdcQuery.mockResolvedValue({ records: [] });
		await listRecentCaseMessagesForAccount(ACCOUNT, 10, {}, { unreadOnly: true });
		expect(sfdcQuery.mock.calls[0][0]).toContain('Message_Read__c = null');
	});
	it('rejects a malformed account id without calling Salesforce', async () => {
		const res = await listRecentCaseMessagesForAccount("001' OR 1=1", 6);
		expect(res.ok).toBe(false);
		expect(sfdcQuery).not.toHaveBeenCalled();
	});
	it('reports a Salesforce failure as a generic error', async () => {
		sfdcQuery.mockRejectedValue(new Error('boom'));
		const res = await listRecentCaseMessagesForAccount(ACCOUNT, 6);
		expect(res).toEqual({ ok: false, error: 'Could not load messages.' });
	});
});

describe('Id lists are chunked so no query exceeds the URL limit (the 414 regression)', () => {
	const ids = Array.from({ length: 1000 }, (_, i) => idN('500', i));

	it('messages: 1000 case ids become several small queries, merged newest-first and cut to the limit', async () => {
		sfdcQuery.mockImplementation(async (soql: string) => {
			expect(encodedLength(soql)).toBeLessThan(URL_LIMIT);
			// Each chunk returns its own newest rows; later chunks hold newer messages.
			const n = sfdcQuery.mock.calls.length;
			return {
				records: [
					msgRow(n * 10, `2026-11-${String(n).padStart(2, '0')}T10:00:00.000Z`),
					msgRow(n * 10 + 1, `2026-10-${String(n).padStart(2, '0')}T10:00:00.000Z`)
				]
			};
		});
		const res = await listRecentAppMessagesForContexts('Case', ids, 3);
		expect(sfdcQuery.mock.calls.length).toBe(Math.ceil(1000 / SOQL_IN_CHUNK));
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.messages).toHaveLength(3);
		const times = res.messages.map((m) => new Date(m.createdAt).getTime());
		expect([...times].sort((a, b) => b - a)).toEqual(times);
	});

	it('required files by case ids: chunked, every query under the limit', async () => {
		sfdcQuery.mockImplementation(async (soql: string) => {
			expect(encodedLength(soql)).toBeLessThan(URL_LIMIT);
			return { records: [] };
		});
		const res = await listRequiredFilesForCases(ids);
		expect(res.ok).toBe(true);
		expect(sfdcQuery.mock.calls.length).toBe(Math.ceil(1000 / SOQL_IN_CHUNK));
	});

	it('onboarding status by case ids: chunked, results from every chunk are merged', async () => {
		sfdcQuery.mockImplementation(async (soql: string) => {
			expect(encodedLength(soql)).toBeLessThan(URL_LIMIT);
			return { records: [] };
		});
		const out = await listOnboardingStatusForCases(ids);
		expect(out.size).toBe(0);
		expect(sfdcQuery.mock.calls.length).toBe(Math.ceil(1000 / SOQL_IN_CHUNK));
	});
});

describe('cases / required files / onboarding by account', () => {
	it('cases: filters by the account stores subquery, with no Id list', async () => {
		sfdcQuery.mockResolvedValue({ records: [] });
		const res = await listCasesForAccount(ACCOUNT);
		expect(res).toEqual({ ok: true, cases: [] });
		const soql = sfdcQuery.mock.calls[0][0] as string;
		expect(soql).toContain(`Store__c IN (SELECT Id FROM Store__c WHERE Account__c = '${ACCOUNT}')`);
		expect(soql).toContain('FROM Case');
		expect(encodedLength(soql)).toBeLessThan(2048);
	});
	it('cases: an invalid account id returns nothing without a round-trip', async () => {
		expect(await listCasesForAccount('nope')).toEqual({ ok: true, cases: [] });
		expect(sfdcQuery).not.toHaveBeenCalled();
	});
	it('required files: store-level uses the subquery, case-level the relationship path', async () => {
		sfdcQuery.mockResolvedValue({ records: [] });
		await listRequiredFilesForAccountStores(ACCOUNT);
		await listRequiredFilesForAccountCases(ACCOUNT);
		expect(sfdcQuery.mock.calls[0][0]).toContain(
			`Store__c IN (SELECT Id FROM Store__c WHERE Account__c = '${ACCOUNT}')`
		);
		expect(sfdcQuery.mock.calls[1][0]).toContain(`Case__r.Store__r.Account__c = '${ACCOUNT}'`);
	});
	it('required files: a bad account id never reaches Salesforce', async () => {
		expect(await listRequiredFilesForAccountStores('x')).toEqual({ ok: true, files: [] });
		expect(await listRequiredFilesForAccountCases('x')).toEqual({ ok: true, files: [] });
		expect(sfdcQuery).not.toHaveBeenCalled();
	});
	it('onboarding: open cases of the account, one query', async () => {
		sfdcQuery.mockResolvedValue({ records: [] });
		const out = await listOnboardingStatusForAccount(ACCOUNT);
		expect(out.size).toBe(0);
		const soql = sfdcQuery.mock.calls[0][0] as string;
		expect(soql).toContain(`Store__c IN (SELECT Id FROM Store__c WHERE Account__c = '${ACCOUNT}')`);
		expect(soql).toContain('IsClosed = false');
	});
});
