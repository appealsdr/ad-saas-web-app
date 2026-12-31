/**
 * Saved Cases views: what a view filters on, which columns it shows and how it
 * opens. Pure functions only — shared by the page, the API and the tests.
 *
 * A view = record types (Salesforce RecordType.Name, "Service" in the UI) + status
 * groups + exact Salesforce statuses ("Detailed status") + columns + default
 * layout. Two standard views (Open, Closed) are built in; users add personal
 * views, or views shared with their account.
 *
 * The URL can carry a "draft": a change to the active view's filters that is not
 * saved yet (`types=` / `status=` / `sfstatus=`). A draft key that equals the
 * view's own value is dropped from the URL.
 */
import { DEFAULT_VIEW_ID, filterIssues, type CaseViewMode, type IssueRow, type SearchableCase } from './case-list';
import {
	STATUS_GROUPS,
	caseStatusGroup,
	emptyGroupCounts,
	matchesExactStatus,
	normalizeExactStatuses,
	normalizeStatusGroups,
	statusGroupLabel,
	statusGroupOf,
	statusGroupsForId,
	type CaseStatusFields,
	type StatusGroup
} from './case-status';

export { DEFAULT_VIEW_ID, STATUS_GROUPS, statusGroupLabel, statusGroupOf, type StatusGroup };

// ─── Columns ────────────────────────────────────────────────────────────

export type CaseColumnId =
	| 'number' | 'subject' | 'orderId' | 'asin' | 'service' | 'status' | 'priority' | 'opened' | 'modified' | 'store';

export const CASE_COLUMNS: readonly { id: CaseColumnId; label: string }[] = [
	{ id: 'number', label: 'Case #' },
	{ id: 'subject', label: 'Subject' },
	{ id: 'orderId', label: 'Order ID' },
	{ id: 'asin', label: 'ASIN' },
	{ id: 'service', label: 'Service' },
	{ id: 'status', label: 'Status' },
	{ id: 'priority', label: 'Priority' },
	{ id: 'opened', label: 'Opened' },
	{ id: 'modified', label: 'Last modified' },
	{ id: 'store', label: 'Store' }
];
export const ALL_COLUMNS: readonly CaseColumnId[] = CASE_COLUMNS.map((c) => c.id);
const COLUMN_IDS = new Set<string>(ALL_COLUMNS);

// ─── Views ──────────────────────────────────────────────────────────────

export type CaseViewKind = 'system' | 'personal' | 'shared';

export interface CaseViewFilters {
	/** RecordType.Name values; empty = any. */
	recordTypes: string[];
	/** Status groups; empty = any. */
	statuses: StatusGroup[];
	/** Exact Salesforce Case.Status values ("Detailed status"); empty = any. Combines with `statuses` by "and". */
	sfStatuses: string[];
}

export interface CaseView extends CaseViewFilters {
	id: string;
	name: string;
	kind: CaseViewKind;
	columns: CaseColumnId[];
	/** Default layout; null = follow the user's remembered choice. */
	layout: CaseViewMode | null;
	/** The signed-in user may rename, change or delete it. */
	editable: boolean;
}

export const SYSTEM_VIEWS: readonly CaseView[] = [
	{ id: 'open', name: 'Open', kind: 'system', recordTypes: [], statuses: ['open', 'in_progress', 'waiting_client', 'waiting_amazon'], sfStatuses: [], columns: [...ALL_COLUMNS], layout: null, editable: false },
	{ id: 'closed', name: 'Closed', kind: 'system', recordTypes: [], statuses: ['closed'], sfStatuses: [], columns: [...ALL_COLUMNS], layout: null, editable: false }
];

export function allViews(custom: readonly CaseView[]): CaseView[] {
	return [...SYSTEM_VIEWS, ...custom];
}

export function findView(views: readonly CaseView[], id: string | null | undefined): CaseView {
	return views.find((v) => v.id === id) ?? views.find((v) => v.id === DEFAULT_VIEW_ID) ?? views[0];
}

// ─── Filtering ──────────────────────────────────────────────────────────

type Filterable = CaseStatusFields & Pick<IssueRow, 'recordTypeName'>;

const norm = (s: string) => s.trim().toLowerCase();

export function matchesFilters(c: Filterable, f: CaseViewFilters): boolean {
	if (f.statuses.length && !f.statuses.includes(caseStatusGroup(c))) return false;
	if (!matchesExactStatus(c, f.sfStatuses)) return false;
	if (f.recordTypes.length) {
		const t = c.recordTypeName ? norm(c.recordTypeName) : null;
		if (t === null || !f.recordTypes.some((r) => norm(r) === t)) return false;
	}
	return true;
}

/** Filters first, then the search box. */
export function applyFilters<T extends Filterable & SearchableCase>(
	issues: T[],
	filters: CaseViewFilters,
	query: string,
	alsoMatched?: ReadonlySet<string>
): T[] {
	return filterIssues(issues.filter((c) => matchesFilters(c, filters)), 'all', query, alsoMatched);
}

export function countForFilters(issues: readonly Filterable[], filters: CaseViewFilters): number {
	return issues.filter((c) => matchesFilters(c, filters)).length;
}

/** Distinct record types in the loaded cases (plus any a saved view already names), sorted. */
export function recordTypeOptions(issues: readonly Pick<IssueRow, 'recordTypeName'>[], extra: readonly string[] = []): string[] {
	const seen = new Map<string, string>();
	for (const name of [...issues.map((c) => c.recordTypeName), ...extra]) {
		if (name && name.trim() && !seen.has(norm(name))) seen.set(norm(name), name.trim());
	}
	return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

// ─── Draft (unsaved filter changes) ─────────────────────────────────────

export interface CaseViewDraft {
	recordTypes?: string[];
	statuses?: StatusGroup[];
	sfStatuses?: string[];
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((x) => b.includes(x));

export function effectiveFilters(view: CaseView, draft: CaseViewDraft): CaseViewFilters {
	return {
		recordTypes: draft.recordTypes ?? view.recordTypes,
		statuses: draft.statuses ?? view.statuses,
		sfStatuses: draft.sfStatuses ?? view.sfStatuses
	};
}

/** Drops draft keys that equal the view's own value. */
export function normalizeDraft(view: CaseView, draft: CaseViewDraft): CaseViewDraft {
	const out: CaseViewDraft = {};
	if (draft.recordTypes && !sameSet(draft.recordTypes, view.recordTypes)) out.recordTypes = draft.recordTypes;
	if (draft.statuses && !sameSet(draft.statuses, view.statuses)) out.statuses = draft.statuses;
	if (draft.sfStatuses && !sameSet(draft.sfStatuses, view.sfStatuses)) out.sfStatuses = draft.sfStatuses;
	return out;
}

export function isDraftModified(view: CaseView, draft: CaseViewDraft): boolean {
	const n = normalizeDraft(view, draft);
	return n.recordTypes !== undefined || n.statuses !== undefined || n.sfStatuses !== undefined;
}

/** Status groups that are selectable as chips in this view. */
export function availableStatuses(view: CaseView): StatusGroup[] {
	return view.statuses.length ? view.statuses : STATUS_GROUPS.map((g) => g.id);
}

/** Chips shown as selected: only when the filter is narrower than the view's own set. */
export function selectedStatuses(view: CaseView, filters: CaseViewFilters): StatusGroup[] {
	const avail = availableStatuses(view);
	const narrowed = filters.statuses.length > 0 && filters.statuses.length < avail.length;
	return narrowed ? filters.statuses : [];
}

/** The statuses a click on `group` produces. Nothing or everything selected = the view's own set. */
export function toggleStatus(view: CaseView, filters: CaseViewFilters, group: StatusGroup): StatusGroup[] {
	const avail = availableStatuses(view);
	const selected = selectedStatuses(view, filters);
	const next = selected.includes(group) ? selected.filter((g) => g !== group) : [...selected, group];
	return next.length === 0 || next.length === avail.length ? view.statuses : next;
}

/** Count per status group among cases that match everything except the status filter. */
export function countByStatusGroup(
	issues: readonly (Filterable & SearchableCase)[],
	filters: CaseViewFilters,
	query: string,
	alsoMatched?: ReadonlySet<string>
): Record<StatusGroup, number> {
	const counts = emptyGroupCounts();
	for (const c of applyFilters([...issues], { ...filters, statuses: [] }, query, alsoMatched)) counts[caseStatusGroup(c)]++;
	return counts;
}

// ─── URL ────────────────────────────────────────────────────────────────

/** Old ids ("waiting", "resolved") still in bookmarked links map to their group. */
export function parseStatusGroups(value: string | null): StatusGroup[] | undefined {
	if (value === null) return undefined;
	if (value === 'all') return undefined; // legacy "All" badge
	return normalizeStatusGroups(value.split(','));
}

/** `sfstatus=Draft|New`: exact Salesforce statuses, in the table's spelling. */
export function parseExactStatuses(value: string | null): string[] | undefined {
	if (value === null) return undefined;
	return normalizeExactStatuses(value.split('|'));
}

export function parseRecordTypes(value: string | null): string[] | undefined {
	if (value === null) return undefined;
	return value.split('|').map((t) => t.trim()).filter(Boolean);
}

export function parseDraft(params: URLSearchParams): CaseViewDraft {
	const draft: CaseViewDraft = {};
	const statuses = parseStatusGroups(params.get('status'));
	const recordTypes = parseRecordTypes(params.get('types'));
	const sfStatuses = parseExactStatuses(params.get('sfstatus'));
	if (statuses !== undefined) draft.statuses = statuses;
	if (sfStatuses !== undefined) draft.sfStatuses = sfStatuses;
	if (recordTypes !== undefined) draft.recordTypes = recordTypes;
	return draft;
}

/** `v=` names the view; an old `?status=resolved` link (no `v`) opens Closed. */
export function resolveViewId(views: readonly CaseView[], params: URLSearchParams): string {
	const v = params.get('v');
	if (v && views.some((x) => x.id === v)) return v;
	const legacy = params.get('status');
	if (!v && legacy === 'resolved') return 'closed';
	return DEFAULT_VIEW_ID;
}

// ─── Saved-view input (API) ─────────────────────────────────────────────

export interface CaseViewInput {
	name: string;
	scope: 'personal' | 'shared';
	recordTypes: string[];
	statuses: StatusGroup[];
	sfStatuses: string[];
	columns: CaseColumnId[];
	layout: CaseViewMode;
}

export const MAX_VIEW_NAME = 60;
export const MAX_RECORD_TYPES = 50;
export const MAX_SF_STATUSES = 50;
export const MAX_VIEWS_PER_USER = 25;

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Validates and normalises a view body; columns come back in canonical order and always include Case #. */
export function parseCaseViewInput(body: unknown): { ok: true; value: CaseViewInput } | { ok: false; error: string } {
	if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid request.' };
	const b = body as Record<string, unknown>;

	const name = typeof b.name === 'string' ? b.name.trim().replace(/\s+/g, ' ') : '';
	if (!name) return { ok: false, error: 'Give the view a name.' };
	if (name.length > MAX_VIEW_NAME) return { ok: false, error: `The name can be at most ${MAX_VIEW_NAME} characters.` };

	const scope = b.scope === 'shared' ? 'shared' : b.scope === 'personal' ? 'personal' : null;
	if (!scope) return { ok: false, error: 'Choose who can see this view.' };

	const layout = b.layout === 'split' ? 'split' : b.layout === 'table' ? 'table' : null;
	if (!layout) return { ok: false, error: 'Choose a layout.' };

	if (!isStringArray(b.recordTypes) || b.recordTypes.length > MAX_RECORD_TYPES) return { ok: false, error: 'Invalid services.' };
	const recordTypes = [...new Set(b.recordTypes.map((t) => t.trim()).filter(Boolean))];
	if (recordTypes.some((t) => t.length > 100 || t.includes('|'))) return { ok: false, error: 'Invalid services.' };

	if (!isStringArray(b.statuses) || b.statuses.some((s) => statusGroupsForId(s).length === 0)) return { ok: false, error: 'Invalid statuses.' };
	const statuses = normalizeStatusGroups(b.statuses);

	// Optional: views saved before "Detailed status" existed send none.
	const rawSf = b.sfStatuses ?? [];
	if (!isStringArray(rawSf) || rawSf.length > MAX_SF_STATUSES || rawSf.some((s) => s.length > 100 || s.includes('|'))) {
		return { ok: false, error: 'Invalid detailed statuses.' };
	}
	const sfStatuses = normalizeExactStatuses(rawSf);

	if (!isStringArray(b.columns) || b.columns.some((c) => !COLUMN_IDS.has(c))) return { ok: false, error: 'Invalid columns.' };
	const wanted = new Set<string>([...(b.columns as string[]), 'number']);
	const columns = ALL_COLUMNS.filter((c) => wanted.has(c));

	return { ok: true, value: { name, scope, recordTypes, statuses, sfStatuses, columns, layout } };
}
