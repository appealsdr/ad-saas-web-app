/** Server-rendered checks of the export controls: row checkboxes, the Export button and the Export dialog. */
import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import CaseTable from '../../src/lib/components/cases/CaseTable.svelte';
import CaseListToolbar from '../../src/lib/components/cases/CaseListToolbar.svelte';
import CaseExportDialog from '../../src/lib/components/cases/CaseExportDialog.svelte';

const html = (c: unknown, props: Record<string, unknown>) => render(c as never, { props } as never).body;
const row = (Id: string, CaseNumber: string) => ({
	Id, CaseNumber, Subject: 's', Status: 'New', Priority: null, CreatedDate: '2026-01-02T00:00:00Z', LastModifiedDate: '2026-01-03T00:00:00Z',
	recordTypeName: null, orderId: null, asin: null, sfdcStoreId: 'sf', localStoreId: 'store-1', storeName: 'Acme'
});
const rows = [row('500A', '00012'), row('500B', '00013')];
const view = { id: 'v1', name: 'Suspensions', kind: 'personal', recordTypes: [], statuses: [], columns: ['number', 'status'], layout: 'table', editable: true };

describe('CaseTable checkboxes', () => {
	it('has none unless asked', () => {
		expect(html(CaseTable, { cases: rows })).not.toContain('type="checkbox"');
	});
	it('has one per row plus select-all, ticked rows checked', () => {
		const out = html(CaseTable, { cases: rows, checked: new Set(['500B']) });
		expect(out.match(/type="checkbox"/g)).toHaveLength(3);
		expect(out).toContain('aria-label="Select all cases"');
		expect(out).toMatch(/aria-label="Select case 00013"[^>]*checked/);
		expect(out).not.toMatch(/aria-label="Select case 00012"[^>]*checked/);
	});
	it('offers to deselect when every row is ticked', () => {
		expect(html(CaseTable, { cases: rows, checked: new Set(['500A', '500B']) })).toContain('aria-label="Deselect all cases"');
	});
});

describe('Export button', () => {
	const toolbar = (over: Record<string, unknown> = {}) =>
		html(CaseListToolbar, { views: [view], activeView: view, shownCount: 2, totalCount: 2, storesTotal: 1, onExport: () => {}, ...over });
	it('shows when the page handles exports, disabled for an empty list', () => {
		expect(toolbar()).toMatch(/<button[^>]*class="[^"]*export[^"]*"[^>]*>/);
		expect(toolbar()).not.toMatch(/<button[^>]*export[^>]*disabled/);
		expect(toolbar({ shownCount: 0 })).toMatch(/<button[^>]*export[^>]*disabled/);
		expect(toolbar({ onExport: null })).not.toContain('Export');
	});
});

describe('CaseExportDialog', () => {
	const dialog = (over: Record<string, unknown> = {}) =>
		html(CaseExportDialog, { view, viewCount: 12, checkedCount: 0, onExport: async () => null, onClose: () => {}, ...over });
	it('offers PDF, CSV and Excel, and the view\'s columns pre-selected', () => {
		const out = dialog();
		for (const t of ['PDF', 'CSV', 'Excel', 'Suspensions', 'All cases in the view', '12 cases']) expect(out).toContain(t);
		const on = [...out.matchAll(/<label class="pill[^"]*on[^"]*"[^>]*>(?:<!--[^>]*-->)*<input[^>]*>(?:<!--[^>]*-->)*([^<]+)/g)].map((m) => m[1]);
		expect(on).toEqual(['Case #', 'Status']);
	});
	it('defaults to the ticked cases when there are some', () => {
		const out = dialog({ checkedCount: 3 });
		expect(out).toMatch(/<label class="card-opt[^"]*on[^"]*"[^>]*>(?:<!--[^>]*-->)*<input type="radio" name="records" value="checked"/);
		expect(out).toMatch(/<strong[^>]*>3<\/strong> cases · 2 columns/);
	});
	it('without ticked cases, explains how to tick them', () => {
		expect(dialog()).toMatch(/value="checked"[^>]*disabled/);
		expect(dialog()).toContain('Tick cases in the table');
		expect(dialog({ canCheck: false })).toContain('Switch to Table');
	});
});
