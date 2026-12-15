/** Cases export: request validation, row and column selection, and the CSV / Excel / PDF writers. */
import { describe, it, expect } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import {
	buildCsv, csvField, dateInZone, dateRangeError, describeDateRange, describeExport, emptyDateRanges, exportCell, exportCounts,
	exportFileName, exportListQuery, fileNameFromDisposition, hasDateRanges, isIsoDay, matchesDateRanges, normalizeColumns,
	parseDateRanges, parseExportRequest, selectExportRows, CSV_BOM, type ExportDateRanges
} from '../../src/lib/cases/case-export';
import { buildPdf, buildXlsx, pdfText } from '../../src/lib/server/cases/case-export-files';
import { SYSTEM_VIEWS, allViews, type CaseView } from '../../src/lib/cases/case-views';

const ID = (n: number) => `500Hn00000Aa${String(n).padStart(3, '0')}AAA`;
const row = (n: number, over: Record<string, unknown> = {}) => ({
	Id: ID(n), CaseNumber: String(44000 + n).padStart(8, '0'), Subject: `Subject ${n}`, Status: 'New', Priority: null,
	CreatedDate: '2026-12-01T03:00:00.000Z', LastModifiedDate: '2026-12-08T12:00:00.000Z', recordTypeName: 'Violation',
	orderId: '112-1234567-1234567', asin: 'B00J5HVJUY', sfdcStoreId: 'a0S000000000001AAA', localStoreId: 'store-1', storeName: 'Acme',
	...over
});
const custom: CaseView = { id: 'v1', name: 'Suspensions', kind: 'personal', recordTypes: ['Suspension'], statuses: [], sfStatuses: [], columns: ['number', 'status'], layout: 'table', editable: true };
const views = allViews([custom]);
const list = (q: string) => new URLSearchParams(q);

describe('parseExportRequest', () => {
	const ok = { format: 'csv', list: 'v=open', columns: ['store', 'subject'] };
	it('normalises columns: canonical order, Case # always included', () => {
		const r = parseExportRequest(ok);
		expect(r).toEqual({ ok: true, value: { format: 'csv', list: 'v=open', columns: ['number', 'subject', 'store'] } });
		expect(normalizeColumns(['modified', 'number', 'opened'])).toEqual(['number', 'opened', 'modified']);
	});
	it('keeps valid ids (de-duplicated) and time zone', () => {
		const r = parseExportRequest({ ...ok, ids: [ID(1), ID(1), ID(2)], timeZone: 'Europe/London' });
		expect(r.ok && r.value).toMatchObject({ ids: [ID(1), ID(2)], timeZone: 'Europe/London' });
	});
	it('keeps date ranges, and treats empty ones as no limit', () => {
		const dates = { opened: { from: '2026-11-01', to: '2026-11-30' }, closed: { from: '', to: null } };
		const r = parseExportRequest({ ...ok, dates });
		expect(r.ok && r.value.dates).toEqual({ opened: { from: '2026-11-01', to: '2026-11-30' }, closed: { from: null, to: null } });
		const none = parseExportRequest({ ...ok, dates: { opened: { from: '', to: '' }, closed: {} } });
		expect(none.ok && 'dates' in none.value).toBe(false);
	});
	it.each([
		[{ ...ok, dates: { opened: { from: '2026-02-30' } } }, 'valid opened date'],
		[{ ...ok, dates: { closed: { to: '12/01/2026' } } }, 'valid closed date'],
		[{ ...ok, dates: { closed: { to: 20261201 } } }, 'valid closed date'],
		[{ ...ok, dates: { opened: { from: '2026-12-02', to: '2026-12-01' } } }, 'ends before it starts'],
		[{ ...ok, dates: 'last week' }, 'Invalid dates'],
		[{ ...ok, dates: { opened: ['2026-12-01'] } }, 'Invalid dates'],
		[{ ...ok, format: 'docx' }, 'PDF, CSV or Excel'],
		[{ ...ok, columns: ['password'] }, 'columns'],
		[{ ...ok, columns: 'number' }, 'columns'],
		[{ ...ok, list: 7 }, 'view'],
		[{ ...ok, list: 'x'.repeat(5000) }, 'view'],
		[{ ...ok, ids: [] }, 'selection'],
		[{ ...ok, ids: ["x' OR 1=1"] }, 'selection'],
		[{ ...ok, ids: Array.from({ length: 1001 }, (_, i) => ID(i)) }, 'selection'],
		[{ ...ok, timeZone: 'Mars/Olympus' }, 'time zone'],
		[null, 'Invalid']
	])('rejects %#', (body, text) => {
		const r = parseExportRequest(body);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toContain(text);
	});
});

describe('selectExportRows', () => {
	const issues = [
		row(1, { Status: 'New', recordTypeName: 'Suspension', Subject: 'Zebra listing' }),
		row(2, { Status: 'Closed', recordTypeName: 'Suspension' }),
		row(3, { Status: 'Waiting on Client', recordTypeName: 'Violation' }),
		row(4, { Status: 'In Progress - Tech', recordTypeName: 'Suspension' })
	];
	const ids = (r: ReturnType<typeof selectExportRows>) => (r.ok ? r.value.rows.map((c) => c.Id) : r);

	it('applies the view, its unsaved filters and the search, in list order', () => {
		expect(ids(selectExportRows(issues, views, list('v=open')))).toEqual([ID(1), ID(3), ID(4)]);
		expect(ids(selectExportRows(issues, views, list('v=closed')))).toEqual([ID(2)]);
		expect(ids(selectExportRows(issues, views, list('v=v1')))).toEqual([ID(1), ID(2), ID(4)]);
		expect(ids(selectExportRows(issues, views, list('v=v1&status=in_progress')))).toEqual([ID(4)]);
		expect(ids(selectExportRows(issues, views, list('v=open&types=Violation')))).toEqual([ID(3)]);
		expect(ids(selectExportRows(issues, views, list('v=open&q=zebra')))).toEqual([ID(1)]);
	});
	it('exports only the ticked rows that are in the view; others (another account\'s too) are dropped', () => {
		const r = selectExportRows(issues, views, list('v=open'), { ids: [ID(4), ID(2), 'a0S999999999999AAA', ID(1)] });
		expect(ids(r)).toEqual([ID(1), ID(4)]);
		expect(r.ok && r.value).toMatchObject({ selectedOnly: true, inView: 3 });
	});
	it('refuses a selection with nothing in the view, an empty view and an unknown view', () => {
		expect(selectExportRows(issues, views, list('v=open'), { ids: ['a0S999999999999AAA'] })).toMatchObject({ ok: false, status: 422 });
		expect(selectExportRows(issues, views, list('v=open&q=nothing-matches'))).toMatchObject({ ok: false, status: 422 });
		expect(selectExportRows(issues, views, list('v=someone-elses-view'))).toMatchObject({ ok: false, status: 404 });
	});
	it('applies the Detailed status filter (exact Salesforce status) from the URL', () => {
		expect(ids(selectExportRows(issues, views, list('v=open&sfstatus=waiting on client')))).toEqual([ID(3)]);
		expect(ids(selectExportRows(issues, views, list('v=v1&sfstatus=New|In Progress - Tech')))).toEqual([ID(1), ID(4)]);
	});
	it('reads old ?status=resolved / waiting links like the page does', () => {
		expect(ids(selectExportRows(issues, views, list('status=resolved')))).toEqual([ID(2)]);
		expect(ids(selectExportRows(issues, views, list('v=open&status=waiting')))).toEqual([ID(3)]);
	});
});

describe('date ranges', () => {
	const range = (over: Partial<ExportDateRanges>): ExportDateRanges => ({ ...emptyDateRanges(), ...over });
	// Opened Nov 5 / Nov 20 / Dec 1 (03:00 UTC = Nov 30 in New York); #2 closed Dec 3, #4 closed with no ClosedDate.
	const issues = [
		row(1, { CreatedDate: '2026-11-05T15:00:00.000Z', ClosedDate: null }),
		row(2, { Status: 'Closed', isClosed: true, CreatedDate: '2026-11-20T15:00:00.000Z', ClosedDate: '2026-12-03T10:00:00.000Z' }),
		row(3, { CreatedDate: '2026-12-01T03:00:00.000Z' }),
		row(4, { Status: 'Closed', isClosed: true, CreatedDate: '2026-11-21T15:00:00.000Z', ClosedDate: null })
	];
	const everything: CaseView = { ...custom, id: 'v-all', name: 'Everything', recordTypes: [] };
	const views = allViews([everything]);
	const all = list('v=v-all');
	const ids = (r: ReturnType<typeof selectExportRows>) => (r.ok ? r.value.rows.map((c) => c.Id) : r);

	it('reads real calendar days only', () => {
		expect(isIsoDay('2026-12-31')).toBe(true);
		expect(isIsoDay('2028-02-29')).toBe(true);
		for (const bad of ['2026-02-29', '2026-13-01', '2026-1-01', '1899-12-31', '2026-12-01T00:00', '']) expect(isIsoDay(bad)).toBe(false);
	});
	it('includes both ends, and an open end is no limit', () => {
		const opened = (from: string | null, to: string | null) => ids(selectExportRows(issues, views, all, { dates: range({ opened: { from, to } }) }));
		expect(opened('2026-11-05', '2026-11-20')).toEqual([ID(1), ID(2)]);
		expect(opened('2026-11-20', null)).toEqual([ID(2), ID(3), ID(4)]);
		expect(opened(null, '2026-11-05')).toEqual([ID(1)]);
	});
	it('reads the days in the user\'s time zone, like the date columns', () => {
		const nov30 = range({ opened: { from: '2026-11-30', to: '2026-11-30' } });
		expect(ids(selectExportRows(issues, views, all, { dates: nov30, timeZone: 'America/New_York' }))).toEqual([ID(3)]);
		expect(selectExportRows(issues, views, all, { dates: nov30, timeZone: 'UTC' })).toMatchObject({ ok: false, status: 422 });
	});
	it('a closed date range leaves out open cases and closed ones with no closed date', () => {
		const closed = range({ closed: { from: '2026-12-01', to: null } });
		expect(ids(selectExportRows(issues, views, all, { dates: closed }))).toEqual([ID(2)]);
		expect(matchesDateRanges(issues[3], closed, 'UTC')).toBe(false);
	});
	it('combines with the view, the ticked rows and the other range', () => {
		const both = range({ opened: { from: '2026-11-01', to: null }, closed: { from: null, to: '2026-12-31' } });
		expect(ids(selectExportRows(issues, views, list('v=closed'), { dates: both }))).toEqual([ID(2)]);
		const opened = range({ opened: { from: '2026-11-15', to: null } });
		const r = selectExportRows(issues, views, all, { ids: [ID(1), ID(2)], dates: opened });
		expect(ids(r)).toEqual([ID(2)]);
		expect(r.ok && r.value).toMatchObject({ selectedOnly: true, inView: 4, dates: opened });
	});
	it('says when nothing is in the dates', () => {
		const none = range({ opened: { from: '2027-01-01', to: null } });
		expect(selectExportRows(issues, views, all, { dates: none })).toMatchObject({ ok: false, status: 422, error: expect.stringContaining('dates you chose') });
		expect(selectExportRows(issues, views, all, { ids: [ID(1)], dates: none })).toMatchObject({ ok: false, status: 422, error: expect.stringContaining('selected cases') });
	});
	it('ignores empty ranges', () => {
		expect(hasDateRanges(emptyDateRanges())).toBe(false);
		const r = selectExportRows(issues, views, all, { dates: emptyDateRanges() });
		expect(r.ok && r.value).toMatchObject({ dates: null });
		expect(ids(r)).toHaveLength(4);
	});
	it('counts what the dialog would export', () => {
		const opened = range({ opened: { from: '2026-11-15', to: null } });
		expect(exportCounts(issues, [ID(1), ID(2)], opened, 'UTC')).toEqual({ all: 3, checked: 1 });
		expect(exportCounts(issues, [ID(1), ID(2)], emptyDateRanges(), 'UTC')).toEqual({ all: 4, checked: 2 });
	});
	it('checks and describes ranges', () => {
		expect(dateRangeError(range({ closed: { from: '2026-12-02', to: '2026-12-01' } }))).toContain('closed date');
		expect(dateRangeError(range({ closed: { from: '2026-12-01', to: '2026-12-01' } }))).toBeNull();
		expect(parseDateRanges(undefined)).toEqual({ ok: true, value: null });
		expect(describeDateRange({ from: '2026-11-01', to: '2026-11-30' })).toBe('Nov 1, 2026 – Nov 30, 2026');
		expect(describeDateRange({ from: '2026-11-01', to: '2026-11-01' })).toBe('Nov 1, 2026');
		expect(describeDateRange({ from: '2026-11-01', to: null })).toBe('On or after Nov 1, 2026');
		expect(describeDateRange({ from: null, to: '2026-11-30' })).toBe('On or before Nov 30, 2026');
	});
});

describe('exportListQuery', () => {
	it('names the view the page shows, uses the search box text, and drops layout and selection', () => {
		const q = new URLSearchParams(exportListQuery(list('view=table&v=gone&status=open&q=old&case=500X'), { viewId: 'open', query: 'new' }));
		expect(Object.fromEntries(q)).toEqual({ v: 'open', status: 'open', q: 'new' });
		expect(new URLSearchParams(exportListQuery(list('q=old'), { viewId: 'closed', query: '' })).has('q')).toBe(false);
	});
});

describe('cell values', () => {
	it('uses the calendar date in the user\'s time zone', () => {
		expect(dateInZone('2026-12-01T03:00:00.000Z', 'America/New_York')).toEqual({ y: 2026, m: 11, d: 30 });
		expect(dateInZone('2026-12-01T03:00:00.000Z', 'UTC')).toEqual({ y: 2026, m: 12, d: 1 });
		expect(dateInZone(null, 'UTC')).toBeNull();
		expect(dateInZone('garbage', 'UTC')).toBeNull();
	});
	it('shows the status the list shows and says when a store is not linked', () => {
		const status = (Status: string, isClosed?: boolean) => exportCell(row(1, { Status, isClosed }), 'status', 'UTC');
		expect(status('Waiting on Amazon')).toEqual({ kind: 'text', text: 'Waiting on Amazon' });
		expect(status('In Progress - Tech')).toEqual({ kind: 'text', text: 'In Progress' });
		expect(status('Draft')).toEqual({ kind: 'text', text: 'Open' });
		expect(status('Canceled - Client')).toEqual({ kind: 'text', text: 'Closed' });
		expect(status('Archived', true)).toEqual({ kind: 'text', text: 'Closed' });
		expect(exportCell(row(1, { localStoreId: null, storeName: null }), 'store', 'UTC')).toEqual({ kind: 'text', text: 'Unlinked store' });
		expect(exportCell(row(1, { orderId: null }), 'orderId', 'UTC')).toEqual({ kind: 'text', text: '' });
	});
});

describe('CSV', () => {
	it('quotes commas, quotes and newlines', () => {
		expect(csvField('plain')).toBe('plain');
		expect(csvField('a,b')).toBe('"a,b"');
		expect(csvField('say "hi"')).toBe('"say ""hi"""');
		expect(csvField('line\nbreak')).toBe('"line\nbreak"');
		expect(csvField('cr\rlf')).toBe('"cr\rlf"');
	});
	it.each(['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx'])('neutralises formula-like text %j', (v) => {
		expect(csvField(v).replace(/^"/, '').startsWith("'")).toBe(true);
	});
	it('guards and quotes together', () => {
		expect(csvField('=HYPERLINK("http://x","y")')).toBe('"\'=HYPERLINK(""http://x"",""y"")"');
	});
	it('writes a BOM, CRLF rows, the chosen columns in table order, and only the rows given', () => {
		const csv = buildCsv([row(1, { Subject: 'Hello, "world"' }), row(2, { Subject: '-5 units' })], normalizeColumns(['subject', 'opened']), 'America/New_York');
		expect(CSV_BOM).toBe(String.fromCharCode(0xfeff));
		expect(csv.startsWith(CSV_BOM)).toBe(true);
		expect(csv.slice(1).split('\r\n')).toEqual([
			'Case #,Subject,Opened',
			'00044001,"Hello, ""world""",2026-11-30',
			"00044002,'-5 units,2026-11-30",
			''
		]);
	});
	it('writes the status the list shows, not the raw Salesforce value', () => {
		const csv = buildCsv([row(1, { Status: 'In Progress - Tech' }), row(2, { Status: 'Resolved - Client' })], ['number', 'status'], 'UTC');
		expect(csv.slice(1).split('\r\n')).toEqual(['Case #,Status', '00044001,In Progress', '00044002,Closed', '']);
	});
	it('keeps non-Latin text', () => {
		expect(buildCsv([row(1, { Subject: '日本語 ✓' })], ['number', 'subject'], 'UTC')).toContain('日本語 ✓');
	});
});

describe('report details and file name', () => {
	it('describes view, filters, search and selection', () => {
		const lines = describeExport({ view: SYSTEM_VIEWS[0], filters: { recordTypes: ['Violation'], statuses: ['waiting_client', 'waiting_amazon'], sfStatuses: ['Waiting on Amazon'] }, query: ' zebra ', inView: 12, selectedOnly: true, count: 3 });
		expect(Object.fromEntries(lines.map((l) => [l.label, l.value]))).toEqual({
			View: 'Open (standard view)', Status: 'Waiting on Client, Waiting on Amazon', 'Detailed status': 'Waiting on Amazon', Service: 'Violation',
			Search: '“zebra”', Records: '3 selected of 12 in the view'
		});
		const all = describeExport({ view: custom, filters: { recordTypes: [], statuses: [], sfStatuses: [] }, query: '', inView: 1, selectedOnly: false, count: 1 });
		expect(all.map((l) => l.value)).toEqual(['Suspensions (personal view)', 'Any', 'Any', 'Any', 'None', 'All 1 case in the view']);
	});
	it('lists the date ranges that are set', () => {
		const dates = { opened: { from: '2026-11-01', to: '2026-11-30' }, closed: { from: null, to: null } };
		const lines = describeExport({ view: custom, filters: { recordTypes: [], statuses: [], sfStatuses: [] }, query: '', inView: 40, selectedOnly: false, count: 7, dates });
		expect(lines.map((l) => l.label)).toEqual(['View', 'Status', 'Detailed status', 'Service', 'Search', 'Opened', 'Records']);
		expect(Object.fromEntries(lines.map((l) => [l.label, l.value]))).toMatchObject({ Opened: 'Nov 1, 2026 – Nov 30, 2026', Records: '7 of 40 cases in the view' });
	});
	it('names the file after the view and the local date', () => {
		const at = new Date('2026-12-10T02:00:00Z');
		expect(exportFileName('Suspensions — waiting on client!', 'xlsx', at, 'America/New_York')).toBe('cases-suspensions-waiting-on-client-2026-12-09.xlsx');
		expect(exportFileName('日本', 'pdf', at, 'UTC')).toBe('cases-view-2026-12-10.pdf');
		expect(fileNameFromDisposition('attachment; filename="cases-open-2026-12-09.csv"')).toBe('cases-open-2026-12-09.csv');
		expect(fileNameFromDisposition('attachment; filename="../../evil.sh"')).toBeNull();
		expect(fileNameFromDisposition(null)).toBeNull();
	});
});

describe('Excel workbook', () => {
	const doc = (over: Record<string, unknown> = {}) => ({
		rows: [row(1, { Subject: '=HYPERLINK("http://x","y")' }), row(2, { orderId: null })],
		columns: normalizeColumns(['subject', 'orderId', 'opened']),
		timeZone: 'America/New_York',
		viewName: 'Open',
		details: [{ label: 'View', value: 'Open (standard view)' }],
		exportedAt: 'Dec 9, 2026, 5:40 PM EST',
		...over
	});
	const open = async (d = doc()) => {
		const files = unzipSync(new Uint8Array(await buildXlsx(d)));
		const text = (name: string) => strFromU8(files[name]);
		const strings = [...text('xl/sharedStrings.xml').matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((m) => m[1]);
		return { files, text, strings };
	};

	it('is a real workbook with a Cases sheet and an About sheet', async () => {
		const { files, text } = await open();
		expect(files['[Content_Types].xml']).toBeDefined();
		expect(text('xl/workbook.xml')).toMatch(/<sheet [^>]*name="Cases"[\s\S]*<sheet [^>]*name="About"/);
	});
	it('has the chosen columns in order, a frozen header and one row per case', async () => {
		const { text, strings } = await open();
		const sheet = text('xl/worksheets/sheet1.xml');
		expect(strings.slice(0, 4)).toEqual(['Case #', 'Subject', 'Order ID', 'Opened']);
		expect(sheet).toContain('state="frozen"');
		expect(sheet.match(/<row /g)).toHaveLength(3);
		expect(sheet).toContain('<dimension ref="A1:D3"/>');
	});
	it('stores formula-like text as text, never as a formula', async () => {
		const { text, strings } = await open();
		expect(text('xl/worksheets/sheet1.xml')).not.toContain('<f>');
		expect(strings).toContain('=HYPERLINK("http://x","y")');
	});
	it('keeps case numbers as text and writes dates as dates', async () => {
		const { text, strings } = await open();
		expect(strings).toContain('00044001');
		expect(text('xl/styles.xml')).toContain('formatCode="yyyy-mm-dd"');
		// 2026-11-30 (local date in New York) as an Excel serial number.
		expect(text('xl/worksheets/sheet1.xml')).toMatch(/<c r="D2"[^>]*><v>46356<\/v><\/c>/);
	});
	it('includes only the rows it is given', async () => {
		const { text } = await open(doc({ rows: [row(7)] }));
		expect(text('xl/worksheets/sheet1.xml').match(/<row /g)).toHaveLength(2);
	});
});

describe('PDF report', () => {
	it('is a landscape PDF with a page per ~20 rows', async () => {
		const pdf = await buildPdf({
			rows: Array.from({ length: 60 }, (_, i) => row(i)),
			columns: normalizeColumns(['subject', 'status', 'store']),
			timeZone: 'UTC',
			viewName: 'Open',
			details: [{ label: 'View', value: 'Open (standard view)' }],
			exportedAt: 'Dec 9, 2026'
		});
		const raw = pdf.toString('latin1');
		expect(raw.startsWith('%PDF-')).toBe(true);
		const pages = raw.match(/\/Type \/Page\b/g)?.length ?? 0;
		expect(pages).toBeGreaterThan(1);
		expect(raw).toMatch(/\/MediaBox \[0 0 792 612\]/);
	});
	it('draws characters the built-in font lacks as "?"', () => {
		expect(pdfText('Café “quoted” — €5\nnext 日本')).toBe('Café “quoted” — €5 next ??');
	});
});
