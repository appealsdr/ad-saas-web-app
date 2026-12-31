/**
 * Cases export (CSV / Excel / PDF): the request the Export dialog sends, which rows and
 * columns go into the file, and the CSV writer. Pure functions only — shared by the page,
 * the export endpoint and the tests. The Excel and PDF writers live in
 * $lib/server/cases/case-export-files.ts.
 *
 * Rows are chosen exactly as the Cases page chooses them: the same view, unsaved filter
 * changes (`status=` / `types=` / `sfstatus=`) and search, read from the list's own URL
 * query. Statuses read as the list shows them (case-status: group label, never the raw
 * Salesforce value). The dialog's Opened / Closed date ranges then narrow those rows.
 */
import { caseTitle, filterByPriority, parsePriorities } from './case-list';
import type { IssueRow } from './case-list';
import { caseStatusBadge } from './case-status';
import {
	ALL_COLUMNS,
	CASE_COLUMNS,
	applyFilters,
	effectiveFilters,
	findView,
	normalizeDraft,
	parseDraft,
	resolveViewId,
	statusGroupLabel,
	type CaseColumnId,
	type CaseView,
	type CaseViewFilters
} from './case-views';

// ─── Formats ────────────────────────────────────────────────────────────

export type ExportFormat = 'pdf' | 'csv' | 'xlsx';

export const EXPORT_FORMATS: readonly { id: ExportFormat; label: string; hint: string; ext: string; mime: string }[] = [
	{ id: 'pdf', label: 'PDF', hint: 'A printable report', ext: 'pdf', mime: 'application/pdf' },
	{ id: 'csv', label: 'CSV', hint: 'Plain text for any tool', ext: 'csv', mime: 'text/csv; charset=utf-8' },
	{
		id: 'xlsx',
		label: 'Excel',
		hint: 'Excel workbook (.xlsx)',
		ext: 'xlsx',
		mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
	}
];
const FORMAT_IDS = new Set<string>(EXPORT_FORMATS.map((f) => f.id));

export function exportFormat(id: ExportFormat) {
	return EXPORT_FORMATS.find((f) => f.id === id) ?? EXPORT_FORMATS[0];
}

// ─── Request ────────────────────────────────────────────────────────────

/** What the user picks in the Export dialog. */
export interface ExportChoice {
	format: ExportFormat;
	columns: CaseColumnId[];
	/** Only the ticked rows, not every case in the view. */
	selectedOnly: boolean;
	/** Also save the columns to the view (views the user can edit). */
	saveColumns: boolean;
	/** Opened / Closed date ranges; empty ends are no limit. */
	dates: ExportDateRanges;
}

export interface CaseExportRequest {
	format: ExportFormat;
	/** The Cases list's URL query (`v`, `status`, `types`, `q`, …): it says which rows the user sees. */
	list: string;
	/** Columns to include; Case # is always included and the order is the table's. */
	columns: CaseColumnId[];
	/** Only these cases (the rows the user ticked). The server keeps only those in the user's view. */
	ids?: string[];
	/** Only cases within these Opened / Closed dates (read in `timeZone`). */
	dates?: ExportDateRanges;
	/** IANA time zone the dates are shown in (the browser's). */
	timeZone?: string;
}

/** The list keeps at most 1000 cases (Salesforce query limit). */
export const MAX_EXPORT_IDS = 1000;
const MAX_LIST_QUERY = 4000;
const SALESFORCE_ID_RE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

export function isValidTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

/** Canonical column order, Case # always included (as in saved views). */
export function normalizeColumns(columns: readonly string[]): CaseColumnId[] {
	const wanted = new Set<string>([...columns, 'number']);
	return ALL_COLUMNS.filter((c) => wanted.has(c));
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function parseExportRequest(body: unknown): { ok: true; value: CaseExportRequest } | { ok: false; error: string } {
	if (!body || typeof body !== 'object') return { ok: false, error: 'Invalid request.' };
	const b = body as Record<string, unknown>;

	if (typeof b.format !== 'string' || !FORMAT_IDS.has(b.format)) return { ok: false, error: 'Choose PDF, CSV or Excel.' };
	const format = b.format as ExportFormat;

	const list = b.list === undefined ? '' : b.list;
	if (typeof list !== 'string' || list.length > MAX_LIST_QUERY) return { ok: false, error: 'Invalid view.' };

	const known = new Set<string>(ALL_COLUMNS);
	if (!isStringArray(b.columns) || b.columns.some((c) => !known.has(c))) return { ok: false, error: 'Invalid columns.' };
	const columns = normalizeColumns(b.columns);

	let ids: string[] | undefined;
	if (b.ids !== undefined && b.ids !== null) {
		if (!isStringArray(b.ids) || b.ids.length === 0 || b.ids.length > MAX_EXPORT_IDS || b.ids.some((id) => !SALESFORCE_ID_RE.test(id))) {
			return { ok: false, error: 'Invalid selection.' };
		}
		ids = [...new Set(b.ids)];
	}

	const dates = parseDateRanges(b.dates);
	if (!dates.ok) return dates;

	let timeZone: string | undefined;
	if (b.timeZone !== undefined && b.timeZone !== null) {
		if (typeof b.timeZone !== 'string' || b.timeZone.length > 64 || !isValidTimeZone(b.timeZone)) {
			return { ok: false, error: 'Invalid time zone.' };
		}
		timeZone = b.timeZone;
	}

	return {
		ok: true,
		value: {
			format,
			list,
			columns,
			...(ids ? { ids } : {}),
			...(dates.value ? { dates: dates.value } : {}),
			...(timeZone ? { timeZone } : {})
		}
	};
}

// ─── Date ranges ────────────────────────────────────────────────────────

/**
 * Calendar days (YYYY-MM-DD), both ends included, read in the export's time zone: the
 * same days the file's date columns show. An empty end is no limit.
 */
export interface DateRange {
	from: string | null;
	to: string | null;
}
export type DateRangeField = 'opened' | 'closed';
export type ExportDateRanges = Record<DateRangeField, DateRange>;

/** Opened = Case.CreatedDate, Closed = Case.ClosedDate. */
export const DATE_RANGE_FIELDS: readonly { id: DateRangeField; label: string }[] = [
	{ id: 'opened', label: 'Opened date' },
	{ id: 'closed', label: 'Closed date' }
];

export const emptyDateRanges = (): ExportDateRanges => ({ opened: { from: null, to: null }, closed: { from: null, to: null } });

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day written YYYY-MM-DD. */
export function isIsoDay(s: string): boolean {
	const m = DAY_RE.exec(s);
	if (!m) return false;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const t = new Date(Date.UTC(y, mo - 1, d));
	return y >= 1900 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

export const isRangeSet = (r: DateRange | null | undefined): boolean => !!(r?.from || r?.to);

export function hasDateRanges(r: ExportDateRanges | null | undefined): r is ExportDateRanges {
	return !!r && DATE_RANGE_FIELDS.some((f) => isRangeSet(r[f.id]));
}

/** The message for a range that ends before it starts, or null. */
export function dateRangeError(r: ExportDateRanges): string | null {
	for (const f of DATE_RANGE_FIELDS) {
		const { from, to } = r[f.id];
		if (from && to && from > to) return `The ${f.label.toLowerCase()} range ends before it starts.`;
	}
	return null;
}

/** `dates` from a request body; missing or empty ends are no limit, and no limit at all is null. */
export function parseDateRanges(v: unknown): { ok: true; value: ExportDateRanges | null } | { ok: false; error: string } {
	if (v === undefined || v === null) return { ok: true, value: null };
	if (typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'Invalid dates.' };
	const out = emptyDateRanges();
	for (const f of DATE_RANGE_FIELDS) {
		const r = (v as Record<string, unknown>)[f.id];
		if (r === undefined || r === null) continue;
		if (typeof r !== 'object' || Array.isArray(r)) return { ok: false, error: 'Invalid dates.' };
		for (const end of ['from', 'to'] as const) {
			const day = (r as Record<string, unknown>)[end];
			if (day === undefined || day === null || day === '') continue;
			if (typeof day !== 'string' || !isIsoDay(day)) return { ok: false, error: `Enter a valid ${f.label.toLowerCase()}.` };
			out[f.id][end] = day;
		}
	}
	const err = dateRangeError(out);
	if (err) return { ok: false, error: err };
	return { ok: true, value: hasDateRanges(out) ? out : null };
}

export type DatedRow = Pick<IssueRow, 'CreatedDate' | 'ClosedDate'>;

/**
 * True when the case is in every range that is set. A case with no date for a set range
 * (an open case, for a Closed range) is left out.
 */
export function matchesDateRanges(c: DatedRow, ranges: ExportDateRanges, timeZone: string): boolean {
	return DATE_RANGE_FIELDS.every(({ id }) => {
		const r = ranges[id];
		if (!isRangeSet(r)) return true;
		const day = isoDate(dateInZone(id === 'opened' ? c.CreatedDate : c.ClosedDate, timeZone));
		return day !== '' && (!r.from || day >= r.from) && (!r.to || day <= r.to);
	});
}

/** What the dialog would export: every case in the view, and the ticked ones, within the dates. */
export function exportCounts(
	cases: readonly (DatedRow & Pick<IssueRow, 'Id'>)[],
	checkedIds: readonly string[],
	dates: ExportDateRanges,
	timeZone: string
): { all: number; checked: number } {
	if (!hasDateRanges(dates)) return { all: cases.length, checked: checkedIds.length };
	const ticked = new Set(checkedIds);
	let all = 0;
	let checked = 0;
	for (const c of cases) {
		if (!matchesDateRanges(c, dates, timeZone)) continue;
		all++;
		if (ticked.has(c.Id)) checked++;
	}
	return { all, checked };
}

const DAY_LABEL = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
function dayLabel(day: string): string {
	const [y, m, d] = day.split('-').map(Number);
	return DAY_LABEL.format(new Date(Date.UTC(y, m - 1, d)));
}

/** "Nov 1, 2026 – Nov 30, 2026", "On or after Nov 1, 2026", … */
export function describeDateRange(r: DateRange): string {
	if (r.from && r.to) return r.from === r.to ? dayLabel(r.from) : `${dayLabel(r.from)} – ${dayLabel(r.to)}`;
	if (r.from) return `On or after ${dayLabel(r.from)}`;
	if (r.to) return `On or before ${dayLabel(r.to)}`;
	return 'Any';
}

// ─── Which rows ─────────────────────────────────────────────────────────

/** What the user exports: the list as the page shows it, optionally narrowed to ticked rows and dates. */
export interface ExportSelection<T> {
	/** Priority filter; empty = any. */
	priorities: string[];
	view: CaseView;
	filters: CaseViewFilters;
	query: string;
	/** Rows in the view, in list order. */
	inView: number;
	/** True when only ticked rows are exported. */
	selectedOnly: boolean;
	/** The date ranges applied, if any. */
	dates: ExportDateRanges | null;
	rows: T[];
}

export interface ExportRowOptions {
	/** Only these cases (the ticked rows). */
	ids?: readonly string[];
	/** Only cases within these Opened / Closed dates. */
	dates?: ExportDateRanges | null;
	/** Time zone the dates are read in (default UTC). */
	timeZone?: string;
	/** Ids the search also matched by description or messages. */
	matched?: ReadonlySet<string>;
}

type Selectable = Parameters<typeof applyFilters>[0][number] & Pick<IssueRow, 'Id'> & DatedRow;

/**
 * Applies the list's view, filters and search to `issues` (which must already be the
 * signed-in account's cases), then keeps only `ids` when given, then only cases within
 * `dates`. Ids that are not in the view — another account's cases included — are
 * dropped, never looked up.
 */
export function selectExportRows<T extends Selectable>(
	issues: T[],
	views: readonly CaseView[],
	list: URLSearchParams,
	{ ids, dates, timeZone = 'UTC', matched }: ExportRowOptions = {}
): { ok: true; value: ExportSelection<T> } | { ok: false; status: number; error: string } {
	const requested = list.get('v');
	const viewId = resolveViewId(views, list);
	if (requested && requested !== viewId) return { ok: false, status: 404, error: 'This view no longer exists. Reload the page and try again.' };

	const view = findView(views, viewId);
	const filters = effectiveFilters(view, normalizeDraft(view, parseDraft(list)));
	const query = list.get('q') ?? '';
	const priorities = parsePriorities(list.get('priority'));
	const inViewRows = filterByPriority(applyFilters(issues, filters, query, matched), priorities);

	let rows = inViewRows;
	if (ids) {
		const wanted = new Set(ids);
		rows = inViewRows.filter((c) => wanted.has(c.Id));
		if (rows.length === 0) return { ok: false, status: 422, error: 'None of the selected cases are in this view any more.' };
	} else if (rows.length === 0) {
		return { ok: false, status: 422, error: 'There are no cases in this view to export.' };
	}
	const dated = hasDateRanges(dates) ? dates : null;
	if (dated) {
		rows = rows.filter((c) => matchesDateRanges(c, dated, timeZone));
		if (rows.length === 0) {
			const error = ids ? 'None of the selected cases are in the dates you chose.' : 'No cases in this view are in the dates you chose.';
			return { ok: false, status: 422, error };
		}
	}
	return { ok: true, value: { view, filters, query, priorities, inView: inViewRows.length, selectedOnly: !!ids, dates: dated, rows } };
}

// ─── Cell values ────────────────────────────────────────────────────────

export type ExportRow = Pick<
	IssueRow,
	| 'CaseNumber' | 'Subject' | 'orderId' | 'asin' | 'recordTypeName' | 'Status' | 'isClosed'
	| 'CreatedDate' | 'LastModifiedDate' | 'ClosedDate' | 'storeName' | 'localStoreId'
> &
	Partial<Pick<IssueRow, 'customSubject' | 'Priority' | 'assigneeName'>>;

/** A cell: text, or a calendar date (in the export's time zone). */
export type ExportCell = { kind: 'text'; text: string } | { kind: 'date'; date: { y: number; m: number; d: number } | null };

export function columnLabel(id: CaseColumnId): string {
	return CASE_COLUMNS.find((c) => c.id === id)?.label ?? id;
}

const zoneDayFormats = new Map<string, Intl.DateTimeFormat>();
function zoneDayFormat(timeZone: string): Intl.DateTimeFormat {
	let f = zoneDayFormats.get(timeZone);
	if (!f) {
		if (zoneDayFormats.size >= 50) zoneDayFormats.clear();
		f = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
		zoneDayFormats.set(timeZone, f);
	}
	return f;
}

/** The calendar date of an ISO timestamp in `timeZone`; null when missing or unreadable. */
export function dateInZone(iso: string | null | undefined, timeZone: string): { y: number; m: number; d: number } | null {
	if (!iso) return null;
	const t = new Date(iso);
	if (Number.isNaN(t.getTime())) return null;
	const parts = zoneDayFormat(timeZone).formatToParts(t);
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
	return { y: get('year'), m: get('month'), d: get('day') };
}

export function isoDate(d: { y: number; m: number; d: number } | null): string {
	if (!d) return '';
	return `${String(d.y).padStart(4, '0')}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
}

/**
 * The value of one column for one case, as the list shows it: the status is the label the
 * list shows, and a case whose store isn't linked here says so. Missing values are empty.
 */
export function exportCell(c: ExportRow, column: CaseColumnId, timeZone: string): ExportCell {
	const text = (v: string | null | undefined): ExportCell => ({ kind: 'text', text: v ?? '' });
	switch (column) {
		case 'number': return text(c.CaseNumber);
		case 'subject': return text(caseTitle(c));
		case 'priority': return text(c.Priority ?? null);
		case 'orderId': return text(c.orderId);
		case 'asin': return text(c.asin);
		case 'service': return text(c.recordTypeName);
		case 'status': return text(caseStatusBadge(c).label);
		case 'opened': return { kind: 'date', date: dateInZone(c.CreatedDate, timeZone) };
		case 'modified': return { kind: 'date', date: dateInZone(c.LastModifiedDate, timeZone) };
		case 'store': return text(c.localStoreId && c.storeName ? c.storeName : 'Unlinked store');
	}
}

export const cellText = (cell: ExportCell): string => (cell.kind === 'text' ? cell.text : isoDate(cell.date));

// ─── CSV ────────────────────────────────────────────────────────────────

/** Characters that make a spreadsheet read a cell as a formula (OWASP CSV injection). */
const FORMULA_START = /^[=+\-@\t\r]/;

/** Neutralises formula-like text with a leading apostrophe, then quotes the field when needed. */
export function csvField(value: string): string {
	const safe = FORMULA_START.test(value) ? `'${value}` : value;
	return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** UTF-8 byte-order mark: lets Excel detect the encoding. */
export const CSV_BOM = '\uFEFF';

/** RFC 4180 CSV (CRLF line ends) with a BOM: header row, then one row per case. */
export function buildCsv(rows: readonly ExportRow[], columns: readonly CaseColumnId[], timeZone: string): string {
	const lines = [columns.map((c) => csvField(columnLabel(c))).join(',')];
	for (const r of rows) lines.push(columns.map((c) => csvField(cellText(exportCell(r, c, timeZone)))).join(','));
	return CSV_BOM + lines.join('\r\n') + '\r\n';
}

// ─── Report header (PDF + Excel "About" sheet) ──────────────────────────

/** Human-readable description of the view's filters, the search, the dates and the selection. */
export function describeExport(
	sel: Pick<ExportSelection<unknown>, 'view' | 'filters' | 'query' | 'inView' | 'selectedOnly'> & {
		count: number;
		dates?: ExportDateRanges | null;
		priorities?: readonly string[];
	}
): {
	label: string;
	value: string;
}[] {
	const viewKind = sel.view.kind === 'system' ? 'standard view' : sel.view.kind === 'shared' ? 'shared view' : 'personal view';
	const statuses = sel.filters.statuses.length ? sel.filters.statuses.map(statusGroupLabel).join(', ') : 'Any';
	const exact = sel.filters.sfStatuses.length ? sel.filters.sfStatuses.join(', ') : 'Any';
	const services = sel.filters.recordTypes.length ? sel.filters.recordTypes.join(', ') : 'Any';
	const dates = hasDateRanges(sel.dates) ? sel.dates : null;
	const records = sel.selectedOnly
		? `${sel.count} selected of ${sel.inView} in the view`
		: dates
			? `${sel.count} of ${sel.inView} case${sel.inView === 1 ? '' : 's'} in the view`
			: `All ${sel.count} case${sel.count === 1 ? '' : 's'} in the view`;
	const dateLines = dates
		? DATE_RANGE_FIELDS.filter((f) => isRangeSet(dates[f.id])).map((f) => ({
				label: f.id === 'opened' ? 'Opened' : 'Closed',
				value: describeDateRange(dates[f.id])
			}))
		: [];
	return [
		{ label: 'View', value: `${sel.view.name} (${viewKind})` },
		{ label: 'Status', value: statuses },
		{ label: 'Detailed status', value: exact },
		{ label: 'Service', value: services },
		...(sel.priorities?.length ? [{ label: 'Priority', value: sel.priorities.join(', ') }] : []),
		{ label: 'Search', value: sel.query.trim() ? `“${sel.query.trim()}”` : 'None' },
		...dateLines,
		{ label: 'Records', value: records }
	];
}

/** "Dec 9, 2026, 5:40 PM EST" in the user's time zone. */
export function formatExportedAt(at: Date, timeZone: string): string {
	return new Intl.DateTimeFormat('en-US', {
		timeZone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
	}).format(at);
}

// ─── File name ──────────────────────────────────────────────────────────

export function exportFileName(viewName: string, format: ExportFormat, at: Date, timeZone: string): string {
	const slug = viewName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'view';
	return `cases-${slug}-${isoDate(dateInZone(at.toISOString(), timeZone))}.${exportFormat(format).ext}`;
}

// ─── Client helpers ─────────────────────────────────────────────────────

/**
 * The list query the export sends: the page's URL with the view the page actually shows
 * (a deleted view's id falls back to Open there) and the search box's current text (the
 * URL catches up with typing a moment later). The server reads it with the page's parser.
 */
export function exportListQuery(pageParams: URLSearchParams, state: { viewId: string; query: string }): string {
	const p = new URLSearchParams(pageParams);
	for (const k of ['view', 'case']) p.delete(k);
	p.set('v', state.viewId);
	if (state.query) p.set('q', state.query);
	else p.delete('q');
	return p.toString();
}

/** The file name in a Content-Disposition header, if it carries a safe one. */
export function fileNameFromDisposition(header: string | null): string | null {
	const m = header?.match(/filename="([^"]+)"/);
	const name = m?.[1] ?? null;
	return name && /^[\w.-]+$/.test(name) ? name : null;
}
