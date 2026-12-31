/**
 * Excel (.xlsx) and PDF writers for the Cases export. Server-only: pdfkit and
 * write-excel-file never ship to the browser. The CSV writer and the cell values are in
 * $lib/cases/case-export.ts.
 */
import PDFDocument from 'pdfkit';
import writeExcelFile from 'write-excel-file/node';
import type { CaseColumnId } from '$lib/cases/case-views';
import { cellText, columnLabel, exportCell, type ExportRow } from '$lib/cases/case-export';

export interface ExportDocument {
	rows: readonly ExportRow[];
	columns: readonly CaseColumnId[];
	timeZone: string;
	viewName: string;
	/** Label / value lines describing the view, filters and selection (describeExport). */
	details: readonly { label: string; value: string }[];
	/** Already formatted in the user's time zone. */
	exportedAt: string;
}

export const REPORT_TITLE = 'Cases report';

// ─── Excel ──────────────────────────────────────────────────────────────

/** Approximate widths in characters. */
const XLSX_WIDTHS: Record<CaseColumnId, number> = {
	number: 12, subject: 60, orderId: 22, asin: 14, service: 18, status: 20, priority: 10, opened: 12, modified: 14, store: 28
};
/** Identifiers stay text, so Excel keeps their leading zeros. */
const TEXT_FORMAT_COLUMNS = new Set<CaseColumnId>(['number', 'orderId', 'asin']);
const NAVY = '#1B2B4B';

type XlsxCell = { value: string | Date | null; type?: StringConstructor | DateConstructor; format?: string; [style: string]: unknown } | null;

/**
 * A workbook with the cases on the first sheet (bold, frozen header row; dates as real
 * dates; text as text, never formulas) and the report details on an "About" sheet.
 */
export async function buildXlsx(doc: ExportDocument): Promise<Buffer> {
	const header: XlsxCell[] = doc.columns.map((c) => ({
		value: columnLabel(c), type: String, fontWeight: 'bold', textColor: '#FFFFFF', backgroundColor: NAVY
	}));
	const body: XlsxCell[][] = doc.rows.map((r) =>
		doc.columns.map((c): XlsxCell => {
			const cell = exportCell(r, c, doc.timeZone);
			if (cell.kind === 'date') {
				// Midnight UTC of the local calendar date: Excel dates have no time zone.
				return cell.date
					? { value: new Date(Date.UTC(cell.date.y, cell.date.m - 1, cell.date.d)), type: Date, format: 'yyyy-mm-dd' }
					: null;
			}
			if (cell.text === '') return null;
			return { value: cell.text, type: String, ...(TEXT_FORMAT_COLUMNS.has(c) ? { format: '@' } : {}) };
		})
	);

	const about: XlsxCell[][] = [
		[{ value: REPORT_TITLE, type: String, fontWeight: 'bold', fontSize: 14 }, null],
		[null, null],
		...doc.details.map((d): XlsxCell[] => [{ value: d.label, type: String, fontWeight: 'bold' }, { value: d.value, type: String }]),
		[{ value: 'Exported', type: String, fontWeight: 'bold' }, { value: doc.exportedAt, type: String }],
		[{ value: 'Dates shown in', type: String, fontWeight: 'bold' }, { value: doc.timeZone, type: String }]
	];

	const file = writeExcelFile(
		[
			{
				sheet: 'Cases',
				data: [header, ...body] as never,
				columns: doc.columns.map((c) => ({ width: XLSX_WIDTHS[c] })),
				stickyRowsCount: 1,
				orientation: 'landscape'
			},
			{ sheet: 'About', data: about as never, columns: [{ width: 16 }, { width: 70 }] }
		],
		{ fontFamily: 'Calibri', fontSize: 11 }
	);
	return file.toBuffer();
}

// ─── PDF ────────────────────────────────────────────────────────────────

/** Relative column widths on the page. */
const PDF_WEIGHTS: Record<CaseColumnId, number> = {
	number: 0.95, subject: 3, orderId: 1.85, asin: 1.15, service: 1.3, status: 1.35, priority: 0.8, opened: 0.95, modified: 1, store: 1.6
};
const COLORS = { navy: '#1B2B4B', text: '#1F2937', muted: '#5B6578', line: '#D9DEE8', zebra: '#F5F7FB', white: '#FFFFFF' };
const MARGIN = { top: 40, bottom: 46, left: 36, right: 36 };
const FONT_SIZE = 8;
const PAD_X = 5;
const PAD_Y = 4;

/**
 * The built-in PDF fonts cover Windows-1252 (Latin) only: anything else is drawn as "?"
 * rather than as a wrong glyph. CSV and Excel keep every character.
 */
const CP1252_EXTRAS = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
export function pdfText(text: string): string {
	let out = '';
	for (const ch of text.normalize('NFC')) {
		const code = ch.codePointAt(0) ?? 0;
		if (ch === '\n' || ch === '\t') out += ' ';
		else if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || CP1252_EXTRAS.has(ch)) out += ch;
		else if (code >= 0x20) out += '?';
	}
	return out;
}

/** A landscape Letter report: title, view details, the table (header repeated on every page), page numbers. */
export async function buildPdf(doc: ExportDocument): Promise<Buffer> {
	const pdf = new PDFDocument({
		size: 'LETTER',
		layout: 'landscape',
		margins: MARGIN,
		bufferPages: true,
		info: { Title: `${REPORT_TITLE} — ${pdfText(doc.viewName)}`, Creator: 'Appeals Doctor', Producer: 'Appeals Doctor' }
	});
	const chunks: Buffer[] = [];
	pdf.on('data', (c: Buffer) => chunks.push(c));
	const done = new Promise<void>((resolve, reject) => {
		pdf.on('end', () => resolve());
		pdf.on('error', reject);
	});

	const left = MARGIN.left;
	const tableWidth = pdf.page.width - MARGIN.left - MARGIN.right;
	const bottom = () => pdf.page.height - MARGIN.bottom;

	// ── Title + details ──
	pdf.font('Helvetica-Bold').fontSize(16).fillColor(COLORS.navy).text(REPORT_TITLE, left, MARGIN.top);
	pdf.moveDown(0.4);
	const details = [...doc.details, { label: 'Exported', value: `${doc.exportedAt} (dates in ${doc.timeZone})` }];
	pdf.fontSize(9);
	for (const d of details) {
		pdf.font('Helvetica-Bold').fillColor(COLORS.muted).text(`${d.label}: `, left, pdf.y, { continued: true, width: tableWidth });
		pdf.font('Helvetica').fillColor(COLORS.text).text(pdfText(d.value));
	}
	let y = pdf.y + 12;

	// ── Table ──
	const totalWeight = doc.columns.reduce((s, c) => s + PDF_WEIGHTS[c], 0);
	const widths = doc.columns.map((c) => (PDF_WEIGHTS[c] / totalWeight) * tableWidth);
	const textOpts = (i: number) => ({ width: widths[i] - 2 * PAD_X, lineGap: 1 });
	const rowHeight = (cells: string[]) =>
		Math.max(...cells.map((t, i) => pdf.heightOfString(t || ' ', textOpts(i)))) + 2 * PAD_Y;

	function drawRow(cells: string[], h: number, style: { fill?: string; color: string; bold: boolean }) {
		if (style.fill) pdf.rect(left, y, tableWidth, h).fill(style.fill);
		pdf.font(style.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(FONT_SIZE).fillColor(style.color);
		let x = left;
		cells.forEach((t, i) => {
			pdf.text(t, x + PAD_X, y + PAD_Y, textOpts(i));
			x += widths[i];
		});
		pdf.moveTo(left, y + h).lineTo(left + tableWidth, y + h).lineWidth(0.5).strokeColor(COLORS.line).stroke();
		y += h;
	}

	const headerCells = doc.columns.map((c) => columnLabel(c));
	pdf.font('Helvetica-Bold').fontSize(FONT_SIZE);
	const headerHeight = rowHeight(headerCells);
	const drawHeader = () => drawRow(headerCells, headerHeight, { fill: COLORS.navy, color: COLORS.white, bold: true });
	drawHeader();

	doc.rows.forEach((r, n) => {
		const cells = doc.columns.map((c) => pdfText(cellText(exportCell(r, c, doc.timeZone))) || '—');
		pdf.font('Helvetica').fontSize(FONT_SIZE);
		const h = rowHeight(cells);
		if (y + h > bottom()) {
			pdf.addPage();
			y = MARGIN.top;
			drawHeader();
		}
		drawRow(cells, h, { fill: n % 2 === 1 ? COLORS.zebra : undefined, color: COLORS.text, bold: false });
	});

	// ── Footer on every page ──
	const range = pdf.bufferedPageRange();
	for (let i = range.start; i < range.start + range.count; i++) {
		pdf.switchToPage(i);
		const footerY = pdf.page.height - MARGIN.bottom + 18;
		pdf.page.margins.bottom = 0; // writing below the bottom margin must not add a page
		pdf.font('Helvetica').fontSize(8).fillColor(COLORS.muted);
		pdf.text(`Appeals Doctor · ${REPORT_TITLE} · ${pdfText(doc.viewName)}`, left, footerY, { width: tableWidth / 2, lineBreak: false });
		pdf.text(`Page ${i - range.start + 1} of ${range.count}`, left + tableWidth / 2, footerY, {
			width: tableWidth / 2, align: 'right', lineBreak: false
		});
		pdf.page.margins.bottom = MARGIN.bottom;
	}

	pdf.end();
	await done;
	return Buffer.concat(chunks);
}
