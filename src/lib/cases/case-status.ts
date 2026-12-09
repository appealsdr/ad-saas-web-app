/**
 * How a Salesforce Case.Status shows in the web app. Every status falls into one
 * of five groups, and each group has one label and one badge colour. This is the
 * only place that reads Case.Status for badges, status filters and counts.
 * Pure functions only — safe on server and client.
 */

export type StatusGroup = 'open' | 'in_progress' | 'waiting_client' | 'waiting_amazon' | 'closed';
export type StatusVariant = 'grey' | 'orange' | 'red' | 'blue' | 'green';

/** In display order (filter chips, view builder). */
export const STATUS_GROUPS: readonly { id: StatusGroup; label: string; variant: StatusVariant }[] = [
	{ id: 'open', label: 'Open', variant: 'grey' },
	{ id: 'in_progress', label: 'In Progress', variant: 'orange' },
	{ id: 'waiting_client', label: 'Waiting on Client', variant: 'red' },
	{ id: 'waiting_amazon', label: 'Waiting on Amazon', variant: 'blue' },
	{ id: 'closed', label: 'Closed', variant: 'green' }
];

/** Salesforce Case.Status values, as written in Salesforce, and the group each one shows as. */
export const SALESFORCE_STATUS_GROUPS: Readonly<Record<string, StatusGroup>> = {
	Draft: 'open',
	New: 'open',
	Assigned: 'open',
	'In Progress - Tech': 'in_progress',
	'Waiting on Client': 'waiting_client',
	'Waiting on Amazon': 'waiting_amazon',
	'Resolved - Tech': 'closed',
	'Resolved - Client': 'closed',
	'Canceled - Client': 'closed',
	'Canceled - AppealsDr': 'closed',
	'Closed - Amazon Denied': 'closed',
	'Closed - No Resolution': 'closed',
	Resolved: 'closed',
	Closed: 'closed'
};

const key = (status: string) => status.trim().replace(/\s+/g, ' ').toLowerCase();
const BY_STATUS = new Map(Object.entries(SALESFORCE_STATUS_GROUPS).map(([s, g]) => [key(s), g]));
const BY_ID = new Map(STATUS_GROUPS.map((g) => [g.id, g]));

/**
 * The group a Salesforce status shows as. Matching ignores case and extra spaces.
 * A status the table doesn't list is Open — unless Salesforce itself counts it as
 * closed (Case.IsClosed, e.g. "Archived"), then Closed.
 */
export function statusGroupOf(status: string | null | undefined, isClosed?: boolean | null): StatusGroup {
	const group = status ? BY_STATUS.get(key(status)) : undefined;
	return group ?? (isClosed ? 'closed' : 'open');
}

export function statusGroupLabel(group: StatusGroup): string {
	return BY_ID.get(group)?.label ?? group;
}

export function statusGroupVariant(group: StatusGroup): StatusVariant {
	return BY_ID.get(group)?.variant ?? 'grey';
}

// ─── Cases ──────────────────────────────────────────────────────────────

/** What a case needs for its status: Case.Status and, when loaded, Case.IsClosed. */
export interface CaseStatusFields {
	Status: string;
	isClosed?: boolean | null;
}

export function caseStatusGroup(c: CaseStatusFields): StatusGroup {
	return statusGroupOf(c.Status, c.isClosed);
}

/** The badge to show for a case: its group's label and colour (never the raw Salesforce value). */
export function caseStatusBadge(c: CaseStatusFields): { group: StatusGroup; label: string; variant: StatusVariant } {
	const group = caseStatusGroup(c);
	return { group, label: statusGroupLabel(group), variant: statusGroupVariant(group) };
}

export function isClosedCase(c: CaseStatusFields): boolean {
	return caseStatusGroup(c) === 'closed';
}

/** The case is waiting for the client to act. */
export function isWaitingOnClientCase(c: CaseStatusFields): boolean {
	return caseStatusGroup(c) === 'waiting_client';
}

/** How many cases fall in each group. */
export function countByGroup(cases: readonly CaseStatusFields[]): Record<StatusGroup, number> {
	const counts = emptyGroupCounts();
	for (const c of cases) counts[caseStatusGroup(c)]++;
	return counts;
}

export function emptyGroupCounts(): Record<StatusGroup, number> {
	return { open: 0, in_progress: 0, waiting_client: 0, waiting_amazon: 0, closed: 0 };
}

// ─── Group ids in saved views and links ─────────────────────────────────

/**
 * Ids used before the five groups existed; saved views and old links still carry
 * them. "waiting" matched both waiting statuses, so it keeps both; "resolved" is
 * now Closed.
 */
const LEGACY_GROUP_IDS: Readonly<Record<string, readonly StatusGroup[]>> = {
	waiting: ['waiting_client', 'waiting_amazon'],
	resolved: ['closed']
};

export function isStatusGroup(id: string): id is StatusGroup {
	return BY_ID.has(id as StatusGroup);
}

/** The groups an id stands for, old ids included; empty when it names none. */
export function statusGroupsForId(id: string): StatusGroup[] {
	const s = id.trim();
	if (isStatusGroup(s)) return [s];
	return [...(LEGACY_GROUP_IDS[s] ?? [])];
}

/** Known ids (old ones mapped to their groups), in display order, without duplicates. */
export function normalizeStatusGroups(ids: readonly string[]): StatusGroup[] {
	const wanted = new Set(ids.flatMap(statusGroupsForId));
	return STATUS_GROUPS.map((g) => g.id).filter((g) => wanted.has(g));
}
