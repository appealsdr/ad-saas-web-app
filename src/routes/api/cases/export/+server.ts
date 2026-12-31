/**
 * POST /api/cases/export — the signed-in user's Cases view as a PDF, CSV or Excel file.
 *
 * Tenant rule: the cases come from listAccountCases (the same query as the Cases list:
 * only the user's account's stores), and the view from the views the user can see. The
 * browser sends the list's URL query and, optionally, the ticked case ids and Opened /
 * Closed date ranges; both only ever narrow that list, so another account's case can never
 * be included.
 */
import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { allViews } from '$lib/cases/case-views';
import {
	buildCsv,
	describeExport,
	exportFileName,
	exportFormat,
	formatExportedAt,
	parseExportRequest,
	selectExportRows
} from '$lib/cases/case-export';
import { accountIdForUser, listCaseViews } from '$lib/server/cases/case-views';
import { listAccountCases } from '$lib/server/cases/account-cases';
import { matchCaseText } from '$lib/server/cases/case-search';
import { buildPdf, buildXlsx } from '$lib/server/cases/case-export-files';
import { logError, describeError } from '$lib/server/error_log';

export const POST: RequestHandler = async ({ request, locals }) => {
	if (!locals.user) throw error(401, 'Sign in required.');
	const userId = locals.user.id;

	const parsed = parseExportRequest(await request.json().catch(() => null));
	if (!parsed.ok) throw error(422, parsed.error);
	const req = parsed.value;

	const accountId = await accountIdForUser(userId);
	if (!accountId) throw error(403, 'No account.');

	const [views, cases] = await Promise.all([listCaseViews(accountId, userId), listAccountCases(accountId, userId)]);
	if (!cases.ok) throw error(502, 'Could not load cases from Salesforce. Please try again.');

	const timeZone = req.timeZone ?? 'UTC';
	const selection = selectExportRows(cases.issues, allViews(views), new URLSearchParams(req.list), {
		ids: req.ids,
		dates: req.dates,
		timeZone,
		// The same description / message matches the list on screen includes.
		matched: await matchCaseText(userId, accountId, cases.issues.map((c) => c.Id), new URLSearchParams(req.list).get('q') ?? '')
	});
	if (!selection.ok) throw error(selection.status, selection.error);
	const sel = selection.value;

	const now = new Date();
	const doc = {
		rows: sel.rows,
		columns: req.columns,
		timeZone,
		viewName: sel.view.name,
		details: describeExport({ ...sel, count: sel.rows.length }),
		exportedAt: formatExportedAt(now, timeZone)
	};

	let body: Buffer | string;
	try {
		body = req.format === 'csv' ? buildCsv(doc.rows, doc.columns, timeZone) : req.format === 'xlsx' ? await buildXlsx(doc) : await buildPdf(doc);
	} catch (e) {
		const desc = describeError(e);
		await logError({
			source: 'cases.export',
			operation: req.format,
			userId,
			accountId,
			errorMessage: desc.errorMessage,
			stack: desc.stack,
			context: { rows: doc.rows.length, columns: doc.columns.length }
		});
		throw error(500, 'Could not create the file. Please try again.');
	}

	const fileName = exportFileName(sel.view.name, req.format, now, timeZone);
	return new Response(typeof body === 'string' ? body : new Uint8Array(body), {
		headers: {
			'content-type': exportFormat(req.format).mime,
			'content-disposition': `attachment; filename="${fileName}"`,
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff',
			'x-export-count': String(doc.rows.length)
		}
	});
};
