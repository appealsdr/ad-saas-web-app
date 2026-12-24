import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { sql } from '$lib/server/db';
import { hasDb, makeAccount, uniq } from '../setup/db';

// Salesforce is replaced by a recorder: these tests prove what WOULD be written, never write anything.
const sf = vi.hoisted(() => ({
	upserts: [] as { findingId: string; payload: Record<string, unknown> }[],
	updates: [] as { id: string; body: Record<string, unknown> }[],
	comments: [] as { caseId: string; body: string }[],
	openCase: null as string | null,
	current: { Description: 'Technician note.\n', IsClosed: false } as { Description: string | null; IsClosed: boolean }
}));
vi.mock('$lib/server/amazon_monitor/salesforce-sync', () => ({
	findOpenCase: async () => ({ ok: true, id: sf.openCase }),
	upsertCase: async (findingId: string, payload: Record<string, unknown>) => { sf.upserts.push({ findingId, payload }); return { ok: true, id: '500TESTCASE' }; },
	addCaseComment: async (caseId: string, body: string) => { sf.comments.push({ caseId, body }); return { ok: true }; },
	closedCaseIds: async () => ({ ok: true, closed: new Set() })
}));
vi.mock('$lib/server/salesforce/client', () => ({
	sfdcQuery: async () => ({ records: [sf.current] }),
	sobjectUpdate: async (_o: string, id: string, body: Record<string, unknown>) => { sf.updates.push({ id, body }); },
	sobjectCreate: async () => ({ success: true }),
	sobjectUpsert: async () => ({}),
	SalesforceApiError: class extends Error {}
}));
vi.mock('$lib/server/salesforce/service-cases', () => ({ getCaseCustomRecordTypeId: async () => 'RT0TEST' }));

import { previewIssueSync, refreshSyncedCase, setIssueSuppressed, syncIssueToCase } from '$lib/server/amazon_monitor/issue-sync';
import { MONITOR_BLOCK_END, MONITOR_BLOCK_START } from '$lib/server/amazon_monitor/case-builder';

const d = describe.skipIf(!hasDb);
const LIVE = { SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_DRY_RUN: 'false', SPAPI_MONITOR_CUSTOMER_FACING: 'true', SPAPI_MONITOR_CREATE_CASES: 'true' };
const saved: Record<string, string | undefined> = {};
const setEnv = (e: Record<string, string>) => { for (const [k, v] of Object.entries(e)) { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; } };
const clearEnv = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; delete saved[k]; } };

d('admin sync to Salesforce (db, Salesforce mocked)', () => {
	let storeId = '';
	let n = 0;

	async function makeFinding(over: { status?: string; summary?: string; severity?: string } = {}) {
		const [f] = await sql<{ id: string }[]>`
			INSERT INTO spapi_issue_findings (store_id, issue_type, subject_key, severity, confidence, status, title, summary, evidence, sources)
			VALUES (${storeId}, 'ODR', ${`US:${++n}`}, ${over.severity ?? 'high'}, 'high', ${over.status ?? 'review'}, 'US Order Defect Rate 1.50% (MFN)', ${over.summary ?? 'ODR 1.50% vs target 1.00%'},
			        ${sql.json({ summary: over.summary ?? 'ODR 1.50% vs target 1.00%', items: [], reason: { rule: 'odr_above_target', detail: 'Order Defect Rate is at or above the target.', observed: 0.015, threshold: 0.01 } })},
			        ${['REPORT_SELLER_PERFORMANCE']})
			RETURNING id`;
		return f.id;
	}

	beforeAll(async () => {
		const acct = await makeAccount({ sfdc: `001SYNC${uniq()}` });
		const [s] = await sql<{ id: string }[]>`
			INSERT INTO stores (account_id, name, marketplaces, seller_id, spapi_status, sfdc_store_id)
			VALUES (${acct.id}, 'Sync Store', 'US', 'A1SYNC', 'connected', 'a0XSYNC') RETURNING id`;
		storeId = s.id;
	});
	beforeEach(() => { sf.upserts.length = 0; sf.updates.length = 0; sf.comments.length = 0; sf.openCase = null; sf.current = { Description: 'Technician note.\n', IsClosed: false }; clearEnv(); });
	afterAll(clearEnv);

	it('is blocked while dry run / customer-facing is off, and says why; preview still works', async () => {
		const id = await makeFinding();
		const r = await syncIssueToCase(id, 'admin:a@x.test');
		expect(r).toMatchObject({ ok: false });
		expect((r as { error: string }).error).toMatch(/Monitoring is off|Dry run/);
		expect(sf.upserts).toHaveLength(0);
		const p = await previewIssueSync(id);
		expect(p?.blocked).toBeTruthy();
		expect(p?.origin).toBe('WebApp-Api-Salesforce');
		expect(p?.description).toContain(MONITOR_BLOCK_START);
		expect(p?.description).toContain('Why it was found:');
		expect(p?.description).toContain('Where to look in Amazon:');
		expect(p?.description).not.toMatch(/@x\.test/); // no staff email in a customer-visible Case
		expect((await sql<{ status: string }[]>`SELECT status FROM spapi_issue_findings WHERE id = ${id}`)[0].status).toBe('review');
	});

	it('creates the Case with Origin WebApp-Api-Salesforce, records who and why, and refuses a second sync', async () => {
		setEnv(LIVE);
		const id = await makeFinding();
		const r = await syncIssueToCase(id, 'admin:a@x.test');
		expect(r).toEqual({ ok: true, caseId: '500TESTCASE', linkedExisting: false });
		expect(sf.upserts).toHaveLength(1);
		expect(sf.upserts[0].findingId).toBe(id);
		expect(sf.upserts[0].payload).toMatchObject({ Origin: 'WebApp-Api-Salesforce', RecordTypeId: 'RT0TEST', Store__c: 'a0XSYNC' });
		expect(String(sf.upserts[0].payload.Description)).toContain(MONITOR_BLOCK_END);
		const [row] = await sql<{ status: string; sfdc_case_id: string; sf_sync_origin: string; sf_synced_by: string; sf_last_hash: string }[]>`
			SELECT status, sfdc_case_id, sf_sync_origin, sf_synced_by, sf_last_hash FROM spapi_issue_findings WHERE id = ${id}`;
		expect(row).toMatchObject({ status: 'case_created', sfdc_case_id: '500TESTCASE', sf_sync_origin: 'admin', sf_synced_by: 'admin:a@x.test' });
		expect(row.sf_last_hash).toHaveLength(32);
		const ev = await sql<{ event_type: string; actor: string }[]>`SELECT event_type, actor FROM spapi_issue_events WHERE finding_id = ${id}`;
		expect(ev).toEqual([{ event_type: 'synced_to_sf', actor: 'admin:a@x.test' }]);
		expect(await syncIssueToCase(id, 'admin:a@x.test')).toMatchObject({ ok: false });
		expect(sf.upserts).toHaveLength(1);
	});

	it('links to an open Case that already exists instead of creating a twin, and leaves its description alone', async () => {
		setEnv(LIVE);
		sf.openCase = '500EXISTING';
		const id = await makeFinding();
		expect(await syncIssueToCase(id, 'admin:a@x.test')).toEqual({ ok: true, caseId: '500EXISTING', linkedExisting: true });
		expect(sf.upserts).toHaveLength(0);
		expect(sf.comments).toHaveLength(1);
		const [row] = await sql<{ status: string; sf_sync_origin: string | null }[]>`SELECT status, sf_sync_origin FROM spapi_issue_findings WHERE id = ${id}`;
		expect(row).toMatchObject({ status: 'linked_existing', sf_sync_origin: null });
		expect(await refreshSyncedCase(id, 'scan')).toBe('skipped_no_case'); // never rewrites a person's Case
		expect(sf.updates).toHaveLength(0);
	});

	it('an unchanged issue sends nothing; a changed one rewrites only the monitor block and comments', async () => {
		setEnv(LIVE);
		const id = await makeFinding();
		await syncIssueToCase(id, 'admin:a@x.test');
		expect(await refreshSyncedCase(id, 'scan')).toBe('unchanged');
		expect(sf.updates).toHaveLength(0);

		// An hourly re-sighting changes only "last seen": still nothing to send.
		await sql`UPDATE spapi_issue_findings SET last_seen_at = now() + interval '3 hours', occurrences = occurrences + 3 WHERE id = ${id}`;
		expect(await refreshSyncedCase(id, 'scan')).toBe('unchanged');

		// Amazon's numbers moved: severity and summary change.
		await sql`UPDATE spapi_issue_findings SET severity = 'critical', summary = 'ODR 2.40% vs target 1.00%', evidence = jsonb_set(evidence, '{summary}', '"ODR 2.40% vs target 1.00%"') WHERE id = ${id}`;
		await sql`INSERT INTO spapi_issue_events (finding_id, store_id, event_type, actor, reason) VALUES (${id}, ${storeId}, 'severity_changed', 'scan', ${sql.json({ rule: 'x', detail: 'Severity went from high to critical.' })})`;
		// The person wrote their notes above the block and added some below it.
		sf.current = { Description: `Technician note.\n\n${MONITOR_BLOCK_START}\nold text\n${MONITOR_BLOCK_END}\nCalled the seller.`, IsClosed: false };
		expect(await refreshSyncedCase(id, 'scan')).toBe('updated');
		expect(sf.updates).toHaveLength(1);
		const text = String(sf.updates[0].body.Description);
		expect(text.startsWith('Technician note.')).toBe(true);
		expect(text.endsWith('Called the seller.')).toBe(true);
		expect(text).toContain('ODR 2.40%');
		expect(text).not.toContain('old text');
		expect(sf.updates[0].body).not.toHaveProperty('Priority'); // people's triage is theirs
		expect(sf.updates[0].body).not.toHaveProperty('Status');
		expect(sf.comments.at(-1)?.body).toContain('Severity went from high to critical.');
		expect(await refreshSyncedCase(id, 'scan')).toBe('unchanged');
		const kinds = (await sql<{ event_type: string }[]>`SELECT event_type FROM spapi_issue_events WHERE finding_id = ${id} ORDER BY occurred_at`).map((e) => e.event_type);
		expect(kinds).toContain('sf_update_sent');
	});

	it('does not touch a closed Case and does not retry it every hour', async () => {
		setEnv(LIVE);
		const id = await makeFinding();
		await syncIssueToCase(id, 'admin:a@x.test');
		await sql`UPDATE spapi_issue_findings SET severity = 'critical', evidence = jsonb_set(evidence, '{summary}', '"changed"') WHERE id = ${id}`;
		sf.current = { Description: 'x', IsClosed: true };
		expect(await refreshSyncedCase(id, 'scan')).toBe('skipped_closed');
		expect(sf.updates).toHaveLength(0);
		expect(await refreshSyncedCase(id, 'scan')).toBe('unchanged');
	});

	it('never writes while dry run is on, even for an already synced issue', async () => {
		setEnv(LIVE);
		const id = await makeFinding();
		await syncIssueToCase(id, 'admin:a@x.test');
		await sql`UPDATE spapi_issue_findings SET severity = 'critical', evidence = jsonb_set(evidence, '{summary}', '"changed again"') WHERE id = ${id}`;
		clearEnv(); // back to the safe defaults
		expect(await refreshSyncedCase(id, 'scan')).toBe('unchanged');
		expect(sf.updates).toHaveLength(0);
	});

	it('suppress and restore only work on an unsynced issue and leave a history entry', async () => {
		const id = await makeFinding();
		expect(await setIssueSuppressed(id, 'admin:a@x.test', true)).toEqual({ ok: true });
		expect((await sql<{ status: string }[]>`SELECT status FROM spapi_issue_findings WHERE id = ${id}`)[0].status).toBe('suppressed');
		expect(await setIssueSuppressed(id, 'admin:a@x.test', true)).toMatchObject({ ok: false });
		expect(await setIssueSuppressed(id, 'admin:a@x.test', false)).toEqual({ ok: true });
		const kinds = (await sql<{ event_type: string }[]>`SELECT event_type FROM spapi_issue_events WHERE finding_id = ${id} ORDER BY occurred_at`).map((e) => e.event_type);
		expect(kinds).toEqual(['suppressed', 'note']);
		setEnv(LIVE);
		const synced = await makeFinding();
		await syncIssueToCase(synced, 'admin:a@x.test');
		expect(await setIssueSuppressed(synced, 'admin:a@x.test', true)).toMatchObject({ ok: false });
	});
});
