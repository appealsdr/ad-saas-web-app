/** Saved Cases views: status groups, filtering, draft handling, URL state and input validation. */
import { describe, it, expect } from 'vitest';
import {
	SYSTEM_VIEWS, allViews, applyFilters, availableStatuses, countByStatusGroup, effectiveFilters, findView,
	isDraftModified, matchesFilters, normalizeDraft, parseCaseViewInput, parseDraft, recordTypeOptions,
	resolveViewId, selectedStatuses, statusGroupOf, toggleStatus, type CaseView
} from '../../src/lib/cases/case-views';

const open = SYSTEM_VIEWS[0];
const closed = SYSTEM_VIEWS[1];
const c = (Status: string, recordTypeName: string | null = 'Suspension', over: Record<string, unknown> = {}) =>
	({ Status, recordTypeName, CaseNumber: '1', Subject: 's', storeName: 'Acme', ...over }) as never;

describe('status groups', () => {
	// Every row of the table is covered in case-status.test.ts; this checks the re-export.
	it.each([
		['Draft', 'open'], ['Escalated', 'open'], ['In Progress - Tech', 'in_progress'],
		['Waiting on Client', 'waiting_client'], ['Waiting on Amazon', 'waiting_amazon'], ['Resolved - Client', 'closed']
	])('%s → %s', (status, group) => expect(statusGroupOf(status)).toBe(group));
});

describe('standard views', () => {
	it('Open is everything not closed, Closed is closed; every case lands in exactly one', () => {
		for (const s of ['Draft', 'Escalated', 'In Progress - Tech', 'Waiting on Client', 'Waiting on Amazon', 'Closed', 'Canceled - Client']) {
			expect([open, closed].filter((v) => matchesFilters(c(s), v))).toHaveLength(1);
		}
		expect(matchesFilters(c('Waiting on Amazon'), open)).toBe(true);
		expect(matchesFilters(c('Closed - Amazon Denied'), open)).toBe(false);
		expect(matchesFilters(c('Archived', 'Suspension', { isClosed: true }), closed)).toBe(true);
	});
});

describe('filters', () => {
	const f = (recordTypes: string[], statuses: never[] = []) => ({ recordTypes, statuses });
	it('matches record types ignoring case, and never matches cases without one', () => {
		expect(matchesFilters(c('Open', 'Suspension'), f(['suspension']))).toBe(true);
		expect(matchesFilters(c('Open', 'Appeal'), f(['Suspension']))).toBe(false);
		expect(matchesFilters(c('Open', null), f(['Suspension']))).toBe(false);
		expect(matchesFilters(c('Open', null), f([]))).toBe(true);
	});
	it('combines record type, status and search', () => {
		const rows = [c('Open', 'A', { CaseNumber: '10' }), c('Closed', 'A', { CaseNumber: '11' }), c('Open', 'B', { CaseNumber: '12', Subject: 'zebra' })];
		expect(applyFilters(rows, { recordTypes: ['A'], statuses: ['open', 'in_progress', 'waiting_client', 'waiting_amazon'] }, '').map((r: any) => r.CaseNumber)).toEqual(['10']);
		expect(applyFilters(rows, { recordTypes: [], statuses: [] }, 'zebra').map((r: any) => r.CaseNumber)).toEqual(['12']);
	});
	it('lists record types once, sorted, including ones a view already names', () => {
		expect(recordTypeOptions([c('Open', 'b'), c('Open', 'A'), c('Open', 'a '), c('Open', null)], ['C'])).toEqual(['A', 'b', 'C']);
	});
	it('counts statuses without applying the status filter', () => {
		const rows = [c('New'), c('Waiting on Client'), c('Waiting on Amazon'), c('Resolved - Tech'), c('Closed', 'Other')];
		const counts = countByStatusGroup(rows, { recordTypes: ['Suspension'], statuses: ['closed'] }, '');
		expect(counts).toEqual({ open: 1, in_progress: 0, waiting_client: 1, waiting_amazon: 1, closed: 1 });
	});
});

describe('status chips', () => {
	const all = { ...open };
	it('offers the view\'s own statuses, or all five for a view with none', () => {
		expect(availableStatuses(open)).toEqual(['open', 'in_progress', 'waiting_client', 'waiting_amazon']);
		expect(availableStatuses(closed)).toEqual(['closed']);
		expect(availableStatuses({ ...open, statuses: [] })).toHaveLength(5);
	});
	it('selects a chip only when the filter is narrower than the view', () => {
		expect(selectedStatuses(open, effectiveFilters(open, {}))).toEqual([]);
		expect(selectedStatuses(open, { recordTypes: [], statuses: ['waiting_amazon'] })).toEqual(['waiting_amazon']);
	});
	it('narrows on click, widens on the second click, and resets when all are chosen', () => {
		const none = effectiveFilters(open, {});
		const one = toggleStatus(open, none, 'waiting_client');
		expect(one).toEqual(['waiting_client']);
		const two = toggleStatus(open, { ...none, statuses: one }, 'open');
		expect(two).toEqual(['waiting_client', 'open']);
		const three = toggleStatus(open, { ...none, statuses: two }, 'waiting_amazon');
		expect(three).toEqual(['waiting_client', 'open', 'waiting_amazon']);
		expect(toggleStatus(open, { ...none, statuses: three }, 'in_progress')).toEqual(open.statuses);
		expect(toggleStatus(open, { ...none, statuses: one }, 'waiting_client')).toEqual(open.statuses);
		expect(all.statuses).toEqual(open.statuses);
	});
});

describe('draft', () => {
	it('drops keys equal to the view and reports whether anything differs', () => {
		expect(normalizeDraft(open, { statuses: ['waiting_amazon', 'waiting_client', 'open', 'in_progress'] })).toEqual({});
		expect(normalizeDraft(open, { statuses: ['waiting_client'], recordTypes: [] })).toEqual({ statuses: ['waiting_client'] });
		expect(isDraftModified(open, {})).toBe(false);
		expect(isDraftModified(open, { recordTypes: ['X'] })).toBe(true);
	});
	it('reads status and types from the URL, ignoring junk and the legacy "all"', () => {
		expect(parseDraft(new URLSearchParams('status=waiting_amazon,bogus&types=A|B'))).toEqual({ statuses: ['waiting_amazon'], recordTypes: ['A', 'B'] });
		expect(parseDraft(new URLSearchParams('status=all'))).toEqual({});
		// Links from before the five groups: "waiting" covered both waiting statuses, "resolved" is Closed.
		expect(parseDraft(new URLSearchParams('status=waiting'))).toEqual({ statuses: ['waiting_client', 'waiting_amazon'] });
		expect(parseDraft(new URLSearchParams('status=resolved,open'))).toEqual({ statuses: ['open', 'closed'] });
		expect(parseDraft(new URLSearchParams(''))).toEqual({});
	});
});

describe('view resolution', () => {
	const custom: CaseView = { id: 'abc', name: 'Mine', kind: 'personal', recordTypes: [], statuses: [], columns: ['number'], layout: 'table', editable: true };
	const views = allViews([custom]);
	const id = (q: string) => resolveViewId(views, new URLSearchParams(q));
	it('defaults to Open, honours v, and ignores unknown ids', () => {
		expect(id('')).toBe('open');
		expect(id('v=closed')).toBe('closed');
		expect(id('v=abc')).toBe('abc');
		expect(id('v=gone')).toBe('open');
	});
	it('sends an old ?status=resolved link to Closed', () => {
		expect(id('status=resolved')).toBe('closed');
		expect(id('status=waiting')).toBe('open');
	});
	it('falls back to Open when a view is missing', () => {
		expect(findView(views, 'gone').id).toBe('open');
		expect(findView(views, null).id).toBe('open');
	});
});

describe('parseCaseViewInput', () => {
	const ok = { name: '  Suspensions  ', scope: 'shared', recordTypes: ['A', 'A', ' B '], statuses: ['closed', 'waiting_client', 'open'], columns: ['store', 'subject'], layout: 'split' };
	it('normalises: trims, de-duplicates, orders statuses and columns, always keeps Case #', () => {
		const r = parseCaseViewInput(ok);
		expect(r).toEqual({ ok: true, value: { name: 'Suspensions', scope: 'shared', recordTypes: ['A', 'B'], statuses: ['open', 'waiting_client', 'closed'], columns: ['number', 'subject', 'store'], layout: 'split' } });
	});
	it('accepts the old status ids a saved view may still send', () => {
		const r = parseCaseViewInput({ ...ok, statuses: ['waiting', 'resolved'] });
		expect(r.ok && r.value.statuses).toEqual(['waiting_client', 'waiting_amazon', 'closed']);
	});
	it.each([
		[{ ...ok, name: '   ' }, 'name'],
		[{ ...ok, name: 'x'.repeat(61) }, 'at most'],
		[{ ...ok, scope: 'world' }, 'who can see'],
		[{ ...ok, layout: 'grid' }, 'layout'],
		[{ ...ok, statuses: ['bogus'] }, 'statuses'],
		[{ ...ok, columns: ['password'] }, 'columns'],
		[{ ...ok, recordTypes: 'A' }, 'services'],
		[{ ...ok, recordTypes: ['a|b'] }, 'services'],
		[null, 'Invalid']
	])('rejects %j', (body, text) => {
		const r = parseCaseViewInput(body);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain(text);
	});
});
