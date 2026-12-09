/** Salesforce Case.Status → the status badge the web app shows (one row per Salesforce value). */
import { describe, it, expect } from 'vitest';
import { render } from 'svelte/server';
import CaseStatusBadge from '../../src/lib/components/cases/CaseStatusBadge.svelte';
import {
	SALESFORCE_STATUS_GROUPS,
	STATUS_GROUPS,
	caseStatusBadge,
	countByGroup,
	exactStatusOptions,
	isClosedCase,
	isWaitingOnClientCase,
	matchesExactStatus,
	normalizeExactStatuses,
	normalizeStatusGroups,
	statusGroupOf,
	statusGroupsForId
} from '../../src/lib/cases/case-status';

/** The agreed table, verbatim: Salesforce Case.Status → web app badge. */
const TABLE: [status: string, badge: string][] = [
	['Draft', 'Open'],
	['New', 'Open'],
	['Assigned', 'Open'],
	['In Progress - Tech', 'In Progress'],
	['Waiting on Client', 'Waiting on Client'],
	['Waiting on Amazon', 'Waiting on Amazon'],
	['Resolved - Tech', 'Closed'],
	['Resolved - Client', 'Closed'],
	['Canceled - Client', 'Closed'],
	['Canceled - AppealsDr', 'Closed'],
	['Closed - Amazon Denied', 'Closed'],
	['Closed - No Resolution', 'Closed'],
	['Resolved', 'Closed'],
	['Closed', 'Closed']
];

describe('Salesforce status → badge', () => {
	it.each(TABLE)('%s → %s', (status, label) => {
		expect(caseStatusBadge({ Status: status }).label).toBe(label);
		// Salesforce's own closed flag never overrides a status the table lists.
		expect(caseStatusBadge({ Status: status, isClosed: label !== 'Closed' }).label).toBe(label);
	});

	it('lists exactly the table, nothing more', () => {
		expect(Object.keys(SALESFORCE_STATUS_GROUPS).sort()).toEqual(TABLE.map(([s]) => s).sort());
	});

	it('has five badges, in order, each with its own colour', () => {
		expect(STATUS_GROUPS.map((g) => g.label)).toEqual(['Open', 'In Progress', 'Waiting on Client', 'Waiting on Amazon', 'Closed']);
		expect(new Set(STATUS_GROUPS.map((g) => g.variant)).size).toBe(5);
	});

	it('ignores case and stray spaces', () => {
		expect(statusGroupOf('  waiting ON  amazon ')).toBe('waiting_amazon');
		expect(statusGroupOf('in progress - TECH')).toBe('in_progress');
	});
});

describe('statuses the table does not list', () => {
	it.each(['Escalated', 'In Progress', 'Waiting', 'Archived', '', null, undefined])('%j → Open', (status) => {
		expect(statusGroupOf(status)).toBe('open');
		expect(caseStatusBadge({ Status: status as string }).label).toBe('Open');
	});

	it('are Closed when Salesforce marks the case closed (e.g. Archived)', () => {
		expect(caseStatusBadge({ Status: 'Archived', isClosed: true })).toEqual({ group: 'closed', label: 'Closed', variant: 'green' });
		expect(caseStatusBadge({ Status: 'Archived', isClosed: false }).label).toBe('Open');
	});
});

describe('case helpers', () => {
	it('closed and waiting-on-client follow the badge', () => {
		expect(isClosedCase({ Status: 'Canceled - Client' })).toBe(true);
		expect(isClosedCase({ Status: 'Waiting on Amazon' })).toBe(false);
		expect(isWaitingOnClientCase({ Status: 'Waiting on Client' })).toBe(true);
		expect(isWaitingOnClientCase({ Status: 'Waiting on Amazon' })).toBe(false);
	});

	it('counts every case in exactly one group', () => {
		const counts = countByGroup(TABLE.map(([Status]) => ({ Status })));
		expect(counts).toEqual({ open: 3, in_progress: 1, waiting_client: 1, waiting_amazon: 1, closed: 8 });
	});
});

describe('group ids from saved views and links', () => {
	it('maps the old ids: "waiting" to both waiting groups, "resolved" to Closed', () => {
		expect(statusGroupsForId('waiting')).toEqual(['waiting_client', 'waiting_amazon']);
		expect(statusGroupsForId('resolved')).toEqual(['closed']);
		expect(statusGroupsForId('closed')).toEqual(['closed']);
		expect(statusGroupsForId('bogus')).toEqual([]);
	});

	it('normalises to known ids, in display order, without duplicates', () => {
		expect(normalizeStatusGroups(['resolved', 'waiting', 'open', 'waiting_client', 'bogus'])).toEqual([
			'open', 'waiting_client', 'waiting_amazon', 'closed'
		]);
	});
});

describe('detailed (exact) status filter', () => {
	const ALL = STATUS_GROUPS.map((g) => g.id);
	it('offers all 14 statuses of the table, under their badge, in table order', () => {
		const options = exactStatusOptions(ALL, []);
		expect(options.flatMap((o) => o.statuses)).toEqual(TABLE.map(([s]) => s));
		expect(options.map((o) => [o.label, o.statuses.length])).toEqual([
			['Open', 3], ['In Progress', 1], ['Waiting on Client', 1], ['Waiting on Amazon', 1], ['Closed', 8]
		]);
		for (const o of options) for (const s of o.statuses) expect(caseStatusBadge({ Status: s }).label).toBe(o.label);
	});
	it('offers only the given groups, plus unlisted statuses found on cases and anything already selected', () => {
		const cases = [{ Status: 'Archived', isClosed: true }, { Status: 'Escalated' }, { Status: 'Draft' }];
		expect(exactStatusOptions(['closed'], cases)).toEqual([
			{ group: 'closed', label: 'Closed', statuses: [...TABLE.filter(([, b]) => b === 'Closed').map(([s]) => s), 'Archived'] }
		]);
		const open = exactStatusOptions(['open', 'in_progress'], cases, ['Closed']);
		expect(open.map((o) => [o.group, o.statuses])).toEqual([
			['open', ['Draft', 'New', 'Assigned', 'Escalated']],
			['in_progress', ['In Progress - Tech']],
			['closed', ['Closed']]
		]);
	});
	it('matches the exact status, ignoring case and spaces; empty matches any', () => {
		expect(matchesExactStatus({ Status: 'Canceled - Client' }, ['canceled -  client'])).toBe(true);
		expect(matchesExactStatus({ Status: 'Canceled - Client' }, ['Canceled - AppealsDr'])).toBe(false);
		expect(matchesExactStatus({ Status: 'Anything' }, [])).toBe(true);
	});
	it('normalises to the table spelling and order, unlisted ones after, A–Z', () => {
		expect(normalizeExactStatuses(['zeta', 'closed', ' ', 'NEW', 'Archived', 'new'])).toEqual(['New', 'Closed', 'Archived', 'zeta']);
	});
});

describe('CaseStatusBadge', () => {
	const html = (props: Record<string, unknown>) => render(CaseStatusBadge as never, { props } as never).body;
	it('shows the mapped label in its colour, not the Salesforce value', () => {
		expect(html({ status: 'In Progress - Tech' })).toMatch(/badge badge-orange[^>]*>(<!--[^>]*-->)*In Progress</);
		expect(html({ status: 'Waiting on Amazon' })).toMatch(/badge badge-blue[^>]*>(<!--[^>]*-->)*Waiting on Amazon</);
		expect(html({ status: 'Canceled - AppealsDr' })).toMatch(/badge badge-green[^>]*>(<!--[^>]*-->)*Closed</);
		expect(html({ status: 'Canceled - AppealsDr' })).not.toContain('AppealsDr');
		expect(html({ status: 'Archived', isClosed: true })).toContain('Closed');
	});
});
