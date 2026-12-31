/** Server-rendered checks of the case list views and the shared workspace. */
import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import CaseTable from '../../src/lib/components/cases/CaseTable.svelte';
import CaseCompactList from '../../src/lib/components/cases/CaseCompactList.svelte';
import CaseListToolbar from '../../src/lib/components/cases/CaseListToolbar.svelte';
import CaseListStatus from '../../src/lib/components/cases/CaseListStatus.svelte';
import CaseWorkspace from '../../src/lib/components/cases/CaseWorkspace.svelte';
import CaseViewBuilder from '../../src/lib/components/cases/CaseViewBuilder.svelte';
import { exactStatusOptions } from '../../src/lib/cases/case-status';

const row = (over: Record<string, unknown> = {}) => ({
	Id: '500A', CaseNumber: '00012', Subject: 'Listing removed', Status: 'In Progress - Tech', Priority: 'High',
	CreatedDate: '2026-01-02T00:00:00Z', LastModifiedDate: '2026-01-03T00:00:00Z', recordTypeName: 'Appeal',
	sfdcStoreId: 'sf', localStoreId: 'store-1', storeName: 'Acme', ...over
});
const rows = [row(), row({ Id: '500B', CaseNumber: '00013', Subject: null, recordTypeName: null, localStoreId: null, storeName: null })];
const html = (c: unknown, props: Record<string, unknown>) => render(c as never, { props } as never).body;

describe('CaseTable', () => {
	const out = html(CaseTable, { cases: rows });
	it('shows only the chosen columns, in the fixed order', () => {
		const some = html(CaseTable, { cases: rows, columns: ['store', 'number', 'status'] });
		expect([...some.matchAll(/<th(?![a-z])[^>]*>(.*?)<\/th>/g)].map((x) => x[1])).toEqual(['Case #', 'Status', 'Store']);
	});
	it('keeps the columns in order', () => {
		const headers = [...out.matchAll(/<th(?![a-z])[^>]*>(.*?)<\/th>/g)].map((x) => x[1]);
		expect(headers).toEqual(['Case #', 'Subject', 'Order ID', 'ASIN', 'Service', 'Status', 'Priority', 'Opened', 'Last modified', 'Store']);
	});
	it('links only linked cases to the canonical URL', () => {
		expect(out).toContain('href="/stores/store-1/issues/500A"');
		expect(out).not.toContain('/issues/500B');
		expect(out).toContain('Unlinked store');
	});
});

describe('CaseCompactList', () => {
	const out = html(CaseCompactList, { cases: rows, selectedId: '500A', hrefFor: (id: string) => `/issues/${id}?view=split` });
	it('shows case number, subject, store, service, priority and status only', () => {
		for (const v of ['00012', 'Listing removed', 'Acme', 'Appeal', 'High priority', 'In Progress']) expect(out).toContain(v);
		for (const v of ['2026']) expect(out).not.toContain(v);
	});
	it('lists outstanding items under the subject, but not for closed cases', () => {
		const steps = { pendingDocs: ['Invoice'], onboardingProvided: false };
		const list = (status: string) => html(CaseCompactList, { cases: [row({ steps, Status: status })], hrefFor: () => '/x' });
		const open = list('Draft');
		expect(open.indexOf('Listing removed')).toBeLessThan(open.indexOf('Onboarding information not provided'));
		expect(open).toMatch(/Required Files: (<!--[^>]*-->)*Invoice/);
		expect(list('Closed')).not.toMatch(/Onboarding information|Required Files/);
	});
	it('shows each status as its badge label, for unlinked cases too', () => {
		expect(out.match(/badge badge-orange[^>]*>(<!--[^>]*-->)*In Progress</g)).toHaveLength(2);
		expect(out).not.toContain('In Progress - Tech');
	});
	it('marks the selection and gives unlinked cases no link', () => {
		expect(out.match(/aria-current="true"/g)).toHaveLength(1);
		expect(out).toContain('href="/issues/500A?view=split"');
		expect(out).not.toContain('/issues/500B');
		expect(out).toContain('Unlinked store');
	});
});

describe('toolbar and states', () => {
	const views = [
		{ id: 'open', name: 'Open', kind: 'system', recordTypes: [], statuses: ['open', 'in_progress', 'waiting_client', 'waiting_amazon'], columns: [], layout: null, editable: false },
		{ id: 'closed', name: 'Closed', kind: 'system', recordTypes: [], statuses: ['closed'], columns: [], layout: null, editable: false },
		{ id: 'v1', name: 'Suspensions', kind: 'shared', recordTypes: ['Suspension'], statuses: [], columns: [], layout: 'table', editable: true }
	];
	const toolbar = (over: Record<string, unknown> = {}) =>
		html(CaseListToolbar, {
			views, activeView: views[0], viewCounts: { open: 2, closed: 1, v1: 4 }, filters: { recordTypes: [], statuses: [], sfStatuses: [] },
			statusCounts: { open: 1, in_progress: 1, waiting_client: 2, waiting_amazon: 3, closed: 0 }, view: 'split', query: 'abc', shownCount: 1, totalCount: 2, storesTotal: 1, ...over
		});
	it('shows standard and saved views as tabs, the active one pressed', () => {
		const out = toolbar();
		for (const v of ['Open', 'Closed', 'Suspensions', 'New view']) expect(out).toContain(v);
		expect(out).toContain('Shared view: ');
		expect(out).toContain('value="abc"');
		expect(out).toMatch(/class="tab[^"]*active[^"]*"[^>]*aria-pressed="true"/);
	});
	it('offers only the view\'s own statuses as chips, with counts', () => {
		const chips = (out: string) =>
			[...out.matchAll(/class="dot dot-([a-z_]+)[^"]*"[^>]*><\/span>(?:<!--[^>]*-->)*([^<]+)<span class="c[^"]*">(?:<!--[^>]*-->)*(\d+)/g)]
				.map((m) => [m[1], m[2], Number(m[3])]);
		expect(chips(toolbar())).toEqual([
			['open', 'Open', 1], ['in_progress', 'In Progress', 1], ['waiting_client', 'Waiting on Client', 2], ['waiting_amazon', 'Waiting on Amazon', 3]
		]);
		expect(chips(toolbar({ activeView: views[1] }))).toEqual([['closed', 'Closed', 0]]);
	});
	it('has a Detailed status filter next to Service, showing what is picked', () => {
		const out = toolbar();
		expect(out.indexOf('Service:')).toBeLessThan(out.indexOf('Detailed status:'));
		expect(out).toMatch(/Detailed status: <strong[^>]*>(<!--[^>]*-->)*Any/);
		expect(toolbar({ filters: { recordTypes: [], statuses: [], sfStatuses: ['Draft'] } })).toMatch(/Detailed status: <strong[^>]*>(<!--[^>]*-->)*Draft/);
		expect(toolbar({ filters: { recordTypes: [], statuses: [], sfStatuses: ['Draft', 'New'] } })).toMatch(/Detailed status: <strong[^>]*>(<!--[^>]*-->)*2 selected/);
	});
	it('marks the layout switch and shows Edit view only for views the user can edit', () => {
		expect(toolbar()).toContain('aria-label="Layout"');
		expect(toolbar()).toContain('Standard view');
		expect(toolbar()).not.toContain('Edit view');
		expect(toolbar({ activeView: views[2] })).toContain('Edit view');
	});
	it('has no unsaved-changes strip', () => {
		expect(toolbar()).not.toContain('Filters changed');
		expect(toolbar()).not.toContain('Save as new view');
	});
	it.each([
		[{ storesTotal: 0 }, 'No stores yet'],
		[{ storesTotal: 2 }, 'No cases yet'],
		[{ storesTotal: 2, totalCount: 3, query: 'zz' }, 'No cases match "zz"'],
		[{ storesTotal: 2, totalCount: 3 }, 'No cases match the current filter'],
		[{ storesTotal: 2, totalCount: 3, shownCount: 3, storesError: 'down' }, 'Showing the last loaded list'],
		[{ storesError: 'down' }, 'Could not load cases from Salesforce']
	])('%o', (props, text) => expect(html(CaseListStatus, props)).toContain(text));
});

describe('CaseWorkspace', () => {
	const data = {
		storeId: 'store-1', storeName: 'Acme', storeMarketplaces: 'US', storeTotalSaved: null,
		case: { ...row(), asin: 'B000', estimatedRevenueAtRisk: 1200 }, onboarding: null,
		conversation: { kind: 'case', contextType: 'Case', contextId: '500A', available: true, unavailableReason: null, canSend: true, sendDisabledReason: null, messages: [], error: null, currentContactId: 'c' },
		requiredFiles: [], filesError: null, timeline: [], historyError: null, currentUser: { id: 'u', displayName: 'U', sfdcContactId: null }
	};
	const common = ['Listing removed', 'Estimated Revenue at Risk', 'Messages', 'Case Documents', 'Case Timeline', 'action="?/post_message"'];
	it('renders the same workspace in both modes; split adds the full-page and back links', () => {
		const full = html(CaseWorkspace, { data, mode: 'full' });
		const split = html(CaseWorkspace, { data, mode: 'split', canonicalHref: '/stores/store-1/issues/500A', backHref: '/issues?view=split' });
		for (const text of common) {
			expect(full).toContain(text);
			expect(split).toContain(text);
		}
		expect(full).not.toContain('Open full page');
		expect(split).toContain('Open full page');
		expect(split).toContain('href="/stores/store-1/issues/500A"');
		expect(split).toContain('Back to cases');
	});
});

describe('CaseViewBuilder', () => {
	const builder = (initial: Record<string, unknown> = {}) =>
		html(CaseViewBuilder, {
			editing: null, initial, serviceOptions: ['Appeal'], countFor: () => 0, onSave: async () => null, onClose: () => {},
			exactStatusOptionsFor: (groups: never[], selected: string[]) => exactStatusOptions(groups, [], selected)
		});
	it('offers every Salesforce status as a Detailed status, under its badge', () => {
		const out = builder();
		expect(out).toContain('Detailed status');
		for (const s of ['Draft', 'Assigned', 'In Progress - Tech', 'Waiting on Amazon', 'Canceled - AppealsDr', 'Closed - No Resolution', 'Resolved']) {
			expect(out).toMatch(new RegExp(`>(<!--[^>]*-->)*${s}(<!--[^>]*-->)*</label>`));
		}
	});
	it('narrows the choices to the chosen status groups and marks the picked ones', () => {
		const out = builder({ statuses: ['waiting_amazon'], sfStatuses: ['Waiting on Amazon'] });
		expect(out).not.toContain('Canceled - Client');
		expect(out).toMatch(/class="pill [^"]*\bon"><input type="checkbox" checked=""[^>]*\/>(<!--[^>]*-->)*Waiting on Amazon<\/label><!--\]--><\/div>/);
	});
});

describe('changing priority from the lists', () => {
	const options = ['High', 'Medium', 'Low'];
	const open = row({ Status: 'New' });
	const closed = row({ Id: '500C', CaseNumber: '00014', Status: 'Closed', isClosed: true });

	it('offers a picker on open linked cases only, outside the row link in split view', () => {
		for (const out of [
			html(CaseTable, { cases: [open, closed], priorityOptions: options }),
			html(CaseCompactList, { cases: [open, closed], hrefFor: () => '/x', priorityOptions: options })
		]) {
			expect(out).toContain('aria-label="Priority of case 00012"');
			expect(out).toContain('aria-label="High priority: case 00012"');
			expect(out).not.toContain('aria-label="High priority: case 00014"');
			expect(out).not.toContain('aria-label="Priority of case 00014"');
			expect(out).not.toMatch(/<a [^>]*>(?:(?!<\/a>)[\s\S])*<select/);
		}
	});
});
