import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'svelte/server';

const sfdcQuery = vi.fn();
const sobjectCreate = vi.fn();
vi.mock('../../src/lib/server/salesforce/client', () => ({
	sfdcQuery: (...a: unknown[]) => sfdcQuery(...a),
	sobjectCreate: (...a: unknown[]) => sobjectCreate(...a),
	sobjectUpdate: vi.fn(),
	SalesforceApiError: class SalesforceApiError extends Error {
		constructor(
			message: string,
			readonly status: number,
			readonly errorCode?: string
		) {
			super(message);
		}
	}
}));
vi.mock('../../src/lib/server/error_log', () => ({ logError: vi.fn(async () => {}) }));

import { SalesforceApiError } from '../../src/lib/server/salesforce/client';
import {
	createAppMessage,
	listAppMessages,
	listRecentAppMessagesForContexts,
	listRecentCaseMessagesForAccount,
	mapAppMessageRow
} from '../../src/lib/server/salesforce/app-messages';
import {
	listRequiredFilesForAccountCases,
	listRequiredFilesForCase,
	listRequiredFilesForCases
} from '../../src/lib/server/salesforce/required-files';
import ConversationPanel from '../../src/lib/components/messages/ConversationPanel.svelte';
import RequiredFiles from '../../src/lib/components/files/RequiredFiles.svelte';
import type { AppMessage, ConversationData } from '../../src/lib/types/app-message';

const CASE_ID = '500000000000001AAA';
const ACCOUNT_ID = '001000000000001AAA';
const CONTACT_ID = '003000000000001AAA';

const missing = (field: string) =>
	new SalesforceApiError(`No such column '${field}' on entity`, 400, 'INVALID_FIELD');
const otherInvalid = () =>
	new SalesforceApiError("No such column 'Bogus__c' on entity", 400, 'INVALID_FIELD');

const msgRow = (over: Record<string, unknown> = {}) => ({
	Id: 'a02000000000001AAA',
	Message_Body__c: 'hi',
	Sender_Type__c: 'internal',
	Sender_Contact__c: null,
	Sender_Contact__r: null,
	CreatedById: 'u',
	CreatedBy: { Name: 'Dana' },
	CreatedDate: '2026-11-20T10:00:00.000Z',
	Reply_To_Message__c: null,
	Message_Read__c: null,
	...over
});
const fileRow = (over: Record<string, unknown> = {}) => ({
	Id: 'a0Y000000000001AAA',
	Name: 'ID',
	Short_Description__c: null,
	Instructions__c: null,
	Accepted_Format__c: 'pdf',
	CreatedDate: '2026-11-20T10:00:00.000Z',
	File_Uploaded__c: false,
	Last_Version__c: null,
	Last_Version__r: null,
	Document_Template__r: null,
	...over
});

beforeEach(() => {
	sfdcQuery.mockReset();
	sobjectCreate.mockReset();
});

describe('message mapping', () => {
	it('maps urgent true/false and the notification timestamp', () => {
		const t = mapAppMessageRow(
			msgRow({ Urgent__c: true, Client_Notified_At__c: '2026-11-20T11:00:00.000Z' }) as never
		);
		expect(t.urgent).toBe(true);
		expect(t.clientNotifiedAt).toBe('2026-11-20T11:00:00.000Z');
		const f = mapAppMessageRow(msgRow({ Urgent__c: false, Client_Notified_At__c: null }) as never);
		expect(f.urgent).toBe(false);
		expect(f.clientNotifiedAt).toBeNull();
	});
	it('missing fields map to false / null', () => {
		const m = mapAppMessageRow(msgRow() as never);
		expect(m.urgent).toBe(false);
		expect(m.clientNotifiedAt).toBeNull();
	});
});

describe('message queries: legacy projection fallback', () => {
	it.each([
		['listAppMessages', () => listAppMessages({ contextType: 'Case', contextId: CASE_ID })],
		[
			'listRecentAppMessagesForContexts',
			() => listRecentAppMessagesForContexts('Case', [CASE_ID], 10)
		],
		['listRecentCaseMessagesForAccount', () => listRecentCaseMessagesForAccount(ACCOUNT_ID, 10)]
	])('%s retries without the new fields on INVALID_FIELD', async (_n, call) => {
		sfdcQuery
			.mockRejectedValueOnce(missing('Urgent__c'))
			.mockResolvedValueOnce({ records: [msgRow()] });
		const res = await call();
		expect(res.ok).toBe(true);
		expect(sfdcQuery).toHaveBeenCalledTimes(2);
		expect(sfdcQuery.mock.calls[0][0]).toContain('Urgent__c');
		expect(sfdcQuery.mock.calls[0][0]).toContain('Client_Notified_At__c');
		expect(sfdcQuery.mock.calls[1][0]).not.toContain('Urgent__c');
		expect(sfdcQuery.mock.calls[1][0]).not.toContain('Client_Notified_At__c');
		if (res.ok) expect(res.messages[0]).toMatchObject({ urgent: false, clientNotifiedAt: null });
	});
	it('also retries when only Client_Notified_At__c is missing', async () => {
		sfdcQuery
			.mockRejectedValueOnce(missing('Client_Notified_At__c'))
			.mockResolvedValueOnce({ records: [] });
		expect((await listAppMessages({ contextType: 'Case', contextId: CASE_ID })).ok).toBe(true);
		expect(sfdcQuery).toHaveBeenCalledTimes(2);
	});
	it('does not retry unrelated INVALID_FIELD errors or other failures', async () => {
		sfdcQuery.mockRejectedValue(otherInvalid());
		expect((await listAppMessages({ contextType: 'Case', contextId: CASE_ID })).ok).toBe(false);
		expect(sfdcQuery).toHaveBeenCalledTimes(1);
		sfdcQuery.mockReset();
		sfdcQuery.mockRejectedValue(new SalesforceApiError('boom', 500, 'UNKNOWN'));
		expect((await listAppMessages({ contextType: 'Case', contextId: CASE_ID })).ok).toBe(false);
		expect(sfdcQuery).toHaveBeenCalledTimes(1);
	});
	it('fails when the legacy retry fails too', async () => {
		sfdcQuery
			.mockRejectedValueOnce(missing('Urgent__c'))
			.mockRejectedValueOnce(new SalesforceApiError('down', 503, 'X'));
		expect((await listAppMessages({ contextType: 'Case', contextId: CASE_ID })).ok).toBe(false);
	});
});

describe('client-created messages', () => {
	it('omit urgency and notification timestamps', async () => {
		sobjectCreate.mockResolvedValue({ success: true, id: 'a02000000000001AAA' });
		await createAppMessage({
			senderContactId: CONTACT_ID,
			body: '<p>x</p>',
			contextType: 'Case',
			contextId: CASE_ID
		});
		const payload = sobjectCreate.mock.calls[0][1];
		expect(payload).not.toHaveProperty('Urgent__c');
		expect(payload).not.toHaveProperty('Client_Notified_At__c');
	});
});

describe('required files: urgent + fallback', () => {
	it('maps Urgent__c true/false/absent', async () => {
		sfdcQuery.mockResolvedValue({
			records: [
				fileRow({ Urgent__c: true }),
				fileRow({ Id: 'a0Y000000000002AAA', Urgent__c: false }),
				fileRow({ Id: 'a0Y000000000003AAA' })
			]
		});
		const res = await listRequiredFilesForCase(CASE_ID);
		expect(res.ok && res.files.map((f) => f.urgent)).toEqual([true, false, false]);
		expect(sfdcQuery.mock.calls[0][0]).toContain('Urgent__c');
	});
	it.each([
		['single parent', () => listRequiredFilesForCase(CASE_ID)],
		['batch by ids', () => listRequiredFilesForCases([CASE_ID])],
		['batch by account', () => listRequiredFilesForAccountCases(ACCOUNT_ID)]
	])('%s retries without Urgent__c on INVALID_FIELD', async (_n, call) => {
		sfdcQuery
			.mockRejectedValueOnce(missing('Urgent__c'))
			.mockResolvedValueOnce({ records: [fileRow({ Case__c: CASE_ID })] });
		const res = await call();
		expect(res.ok).toBe(true);
		expect(sfdcQuery).toHaveBeenCalledTimes(2);
		expect(sfdcQuery.mock.calls[0][0]).toContain('Urgent__c');
		expect(sfdcQuery.mock.calls[1][0]).not.toContain('Urgent__c');
		if (res.ok) expect(res.files[0].urgent).toBe(false);
	});
	it('real query errors still surface', async () => {
		sfdcQuery.mockRejectedValue(otherInvalid());
		const res = await listRequiredFilesForCase(CASE_ID);
		expect(res.ok).toBe(false);
		expect(sfdcQuery).toHaveBeenCalledTimes(1);
		sfdcQuery.mockReset();
		sfdcQuery.mockRejectedValue(new SalesforceApiError('boom', 500, 'UNKNOWN'));
		expect((await listRequiredFilesForCases([CASE_ID])).ok).toBe(false);
	});
});

describe('Urgent badges', () => {
	const m = (over: Partial<AppMessage> = {}): AppMessage => ({
		Id: 'm1',
		body: '<p>Hello</p>',
		senderType: 'internal',
		senderContactId: null,
		senderContactName: null,
		createdByName: 'Dana',
		createdById: 'u1',
		displayName: 'Dana',
		createdAt: '2026-11-20T10:00:00.000Z',
		replyToMessageId: null,
		messageRead: null,
		urgent: false,
		clientNotifiedAt: null,
		...over
	});
	const conv = (kind: ConversationData['kind'], messages: AppMessage[]): ConversationData => ({
		kind,
		contextType: kind === 'case' ? 'Case' : 'Account',
		contextId: 'x',
		available: true,
		unavailableReason: null,
		canSend: true,
		sendDisabledReason: null,
		messages,
		error: null,
		currentContactId: null
	});
	const panel = (c: ConversationData) =>
		render(ConversationPanel, { props: { conversation: c } }).body;

	it('shows Urgent on urgent case messages only', () => {
		expect(panel(conv('case', [m({ urgent: true })]))).toContain('>Urgent<');
		expect(panel(conv('case', [m()]))).not.toContain('>Urgent<');
		expect(panel(conv('account', [m({ urgent: true })]))).not.toContain('>Urgent<');
	});

	const file = (urgent: boolean) => ({
		id: 'f1',
		name: 'Tax ID',
		shortDescription: null,
		instructions: null,
		acceptedFormats: ['pdf'],
		urgent,
		uploaded: false,
		upload: null,
		example: null
	});
	const rf = (props: Record<string, unknown>) =>
		render(RequiredFiles, {
			props: { uploadAction: '?/u', clearAction: '?/c', buildDownloadUrl: () => '', ...props }
		}).body;

	it('shows Urgent on urgent files only when showUrgent is set (case page)', () => {
		expect(rf({ files: [file(true)], showUrgent: true })).toContain('>Urgent<');
		expect(rf({ files: [file(false)], showUrgent: true })).not.toContain('>Urgent<');
		expect(rf({ files: [file(true)] })).not.toContain('>Urgent<');
	});
});
