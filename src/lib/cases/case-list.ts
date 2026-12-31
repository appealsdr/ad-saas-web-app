/**
 * Case list rules shared by the account-wide Cases page (table + split view) and
 * the store page: status filter, search, URL state, view preference and
 * selection reconciliation. Which status group a case is in is decided in
 * ./case-status. Pure functions only — safe on server and client.
 */
import type { CaseSummaryWithStore } from '$lib/server/salesforce/cases';
import type { CaseSteps } from '$lib/server/salesforce/case-steps';
import type { CaseViewDraft } from './case-views';
import { STATUS_GROUPS, caseStatusGroup, isStatusGroup, type CaseStatusFields, type StatusGroup } from './case-status';

export interface IssueRow extends CaseSummaryWithStore {
	/** The store's ';'-joined marketplace codes, for Amazon links. */
	storeMarketplaces?: string | null;
	localStoreId: string | null;
	storeName: string | null;
	/** Who the case is assigned to (explicit assignment, else the store's point of contact). */
	assigneeContactId?: string | null;
	assigneeUserId?: string | null;
	assigneeName?: string | null;
	/** Outstanding documents / onboarding info; undefined for closed cases. */
	steps?: CaseSteps;
}

/** A status group, or every case. */
export type IssueFilter = 'all' | StatusGroup;
export type CaseViewMode = 'table' | 'split';

/** The saved view shown when the URL names none (the built-in "Open" view). */
export const DEFAULT_VIEW_ID = 'open';

export const ISSUE_FILTERS: readonly { id: IssueFilter; label: string }[] = [
	{ id: 'all', label: 'All' },
	...STATUS_GROUPS.map(({ id, label }) => ({ id, label }))
];

export function filterLabel(filter: IssueFilter): string {
	return ISSUE_FILTERS.find((f) => f.id === filter)?.label ?? 'All';
}

// ─── Status ─────────────────────────────────────────────────────────────

export function matchesIssueFilter(c: CaseStatusFields, filter: IssueFilter): boolean {
	return filter === 'all' || caseStatusGroup(c) === filter;
}

/** The case's title: Subject__c, else the standard Subject. */
export function caseTitle(c: { Subject: string | null; customSubject?: string | null }): string | null {
	return c.customSubject?.trim() || c.Subject || null;
}

export type SearchableCase = CaseStatusFields &
	Pick<IssueRow, 'CaseNumber' | 'Subject' | 'storeName'> &
	Partial<Pick<IssueRow, 'Id' | 'customSubject' | 'Priority' | 'recordTypeName' | 'orderId' | 'asin' | 'assigneeName'>>;

/**
 * Status group + case-insensitive search over the case's fields. `alsoMatched` holds the ids the server
 * found by description or messages (/api/cases/search), which the browser does not have.
 */
export function filterIssues<T extends SearchableCase>(
	issues: T[],
	filter: IssueFilter,
	query: string,
	alsoMatched?: ReadonlySet<string>
): T[] {
	const q = query.toLowerCase();
	const searching = query.trim() !== '';
	return issues.filter((c) => {
		if (!matchesIssueFilter(c, filter)) return false;
		if (!searching) return true;
		if (c.Id && alsoMatched?.has(c.Id)) return true;
		return [
			c.CaseNumber, c.customSubject, c.Subject, c.storeName, c.Status, c.Priority,
			c.recordTypeName, c.orderId, c.asin, c.assigneeName
		].some((v) => !!v && v.toLowerCase().includes(q));
	});
}

// ─── Assignee ───────────────────────────────────────────────────────────

/** `all`, `me`, `others` (assigned to someone other than me) or a contact id. */
export type AssigneeFilter = string;

export function filterByAssignee<T extends Pick<IssueRow, 'assigneeContactId'>>(
	issues: T[],
	filter: AssigneeFilter,
	myContactId: string | null
): T[] {
	if (!filter || filter === 'all') return issues;
	if (filter === 'me') return issues.filter((c) => !!myContactId && c.assigneeContactId === myContactId);
	if (filter === 'others') return issues.filter((c) => !!c.assigneeContactId && c.assigneeContactId !== myContactId);
	return issues.filter((c) => c.assigneeContactId === filter);
}

/** The `priority` URL param: picklist values joined by `|`. */
export function parsePriorities(value: string | null | undefined): string[] {
	return [...new Set((value ?? '').split('|').map((v) => v.trim()).filter(Boolean))];
}

/** Cases with any of the chosen priorities; no choice = all. */
export function filterByPriority<T extends { Priority?: string | null }>(issues: T[], selected: readonly string[]): T[] {
	if (!selected.length) return issues;
	const wanted = new Set(selected.map((p) => p.toLowerCase()));
	return issues.filter((c) => !!c.Priority && wanted.has(c.Priority.toLowerCase()));
}

/** People cases are assigned to, for the filter dropdown. */
export function assigneeOptions(issues: Pick<IssueRow, 'assigneeContactId' | 'assigneeName'>[]): { id: string; name: string }[] {
	const seen = new Map<string, string>();
	for (const c of issues) if (c.assigneeContactId && c.assigneeName) seen.set(c.assigneeContactId, c.assigneeName);
	return [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Presentation ───────────────────────────────────────────────────────

export function fmtDateShort(iso: string | null | undefined): string {
	if (!iso) return '—';
	try {
		return new Date(iso).toLocaleDateString();
	} catch {
		return iso;
	}
}

// ─── Links ──────────────────────────────────────────────────────────────

/** Canonical full-page URL; null when the case's store isn't local (nothing to link to). */
export function canonicalCaseHref(c: Pick<IssueRow, 'Id' | 'localStoreId'>): string | null {
	return c.localStoreId ? `/stores/${c.localStoreId}/issues/${c.Id}` : null;
}

export interface CaseListState {
	view: CaseViewMode;
	/** Active saved view; omitted from the URL when it is the default one. */
	viewId?: string;
	/** Unsaved filter changes on top of the view (already normalised). */
	draft?: CaseViewDraft;
	query: string;
	/** Assignee filter (`me`, `others`, a contact id); omitted when everyone. */
	assignee?: string;
	/** Priority filter; omitted when any. */
	priorities?: readonly string[];
	/** Selected case: a path segment in split view, `?case=` (remembered only) in table view. */
	caseId?: string | null;
}

export function caseListHref({ view, viewId, draft, query, caseId, assignee, priorities }: CaseListState): string {
	const params = new URLSearchParams({ view });
	if (viewId && viewId !== DEFAULT_VIEW_ID) params.set('v', viewId);
	if (draft?.statuses) params.set('status', draft.statuses.join(','));
	if (draft?.recordTypes) params.set('types', draft.recordTypes.join('|'));
	if (draft?.sfStatuses) params.set('sfstatus', draft.sfStatuses.join('|'));
	if (query !== '') params.set('q', query);
	if (assignee && assignee !== 'all') params.set('as', assignee);
	if (priorities?.length) params.set('priority', priorities.join('|'));
	if (view === 'table') {
		if (caseId) params.set('case', caseId);
		return `/issues?${params}`;
	}
	return `/issues${caseId ? `/${encodeURIComponent(caseId)}` : ''}?${params}`;
}

// ─── URL parsing + view preference ──────────────────────────────────────

export function parseViewMode(value: string | null | undefined): CaseViewMode | null {
	return value === 'table' || value === 'split' ? value : null;
}

export function parseIssueFilter(value: string | null | undefined): IssueFilter {
	return value && isStatusGroup(value) ? value : 'all';
}

/**
 * URL wins; a selected-case route without `view` is split (the path asks for the
 * detail pane); otherwise the saved view's own layout, then the stored
 * preference, otherwise Table.
 */
export function resolveViewMode(input: {
	urlView: string | null | undefined;
	stored: CaseViewMode | null;
	hasCaseRoute?: boolean;
	/** The active saved view's default layout, if it has one. */
	viewLayout?: CaseViewMode | null;
}): CaseViewMode {
	return (
		parseViewMode(input.urlView) ??
		(input.hasCaseRoute ? 'split' : (input.viewLayout ?? input.stored ?? 'table'))
	);
}

export const VIEW_STORAGE_KEY = 'cases:view:v1';

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>;

/** localStorage can throw (privacy mode, blocked storage) — a lost preference is not an error. */
export function readStoredView(storage: () => KeyValueStore): CaseViewMode | null {
	try {
		return parseViewMode(storage().getItem(VIEW_STORAGE_KEY));
	} catch {
		return null;
	}
}

export function writeStoredView(storage: () => KeyValueStore, view: CaseViewMode): void {
	try {
		storage().setItem(VIEW_STORAGE_KEY, view);
	} catch {
		/* ignore */
	}
}

// ─── Selection reconciliation ───────────────────────────────────────────

/**
 * Which case should be selected after the visible list changed.
 *
 * Keeps the selection while it is still selectable and visible. Otherwise takes
 * the next selectable row after its old position, then the previous one, then the
 * first selectable row. Returns null when nothing selectable matches.
 */
export function reconcileSelection(
	previousVisibleIds: readonly string[],
	nextSelectableIds: readonly string[],
	selectedId: string | null
): string | null {
	const selectable = new Set(nextSelectableIds);
	if (selectedId && selectable.has(selectedId)) return selectedId;
	const at = selectedId ? previousVisibleIds.indexOf(selectedId) : -1;
	if (at >= 0) {
		for (let i = at + 1; i < previousVisibleIds.length; i++) {
			if (selectable.has(previousVisibleIds[i])) return previousVisibleIds[i];
		}
		for (let i = at - 1; i >= 0; i--) {
			if (selectable.has(previousVisibleIds[i])) return previousVisibleIds[i];
		}
	}
	return nextSelectableIds[0] ?? null;
}

/** Text for the polite live region; empty when there is nothing worth announcing. */
export function describeListChange(input: {
	removed: readonly string[];
	/** Case number now selected because the previous one left the list. */
	nowSelected?: string | null;
	selectionCleared?: boolean;
}): string {
	const parts: string[] = [];
	if (input.removed.length === 1) {
		parts.push(`Case ${input.removed[0]} no longer matches the current filters and was removed from the list.`);
	} else if (input.removed.length > 1) {
		parts.push(`${input.removed.length} cases no longer match the current filters and were removed from the list.`);
	}
	if (input.nowSelected) parts.push(`Case ${input.nowSelected} is now selected.`);
	else if (input.selectionCleared) parts.push('No matching case is selected.');
	return parts.join(' ');
}
