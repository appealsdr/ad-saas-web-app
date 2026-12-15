/**
 * Browser side of the Cases export: asks the server for the file and saves it. Resolves to
 * an error message, or to how many cases the file holds once the download started.
 */
import { exportFormat, fileNameFromDisposition, type CaseExportRequest } from './case-export';

export type CaseExportResult = { ok: true; count: number | null } | { ok: false; error: string };

/** The browser's IANA time zone: the export reads and writes dates in it. */
export function browserTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export async function downloadCaseExport(req: CaseExportRequest): Promise<CaseExportResult> {
	let res: Response;
	try {
		res = await fetch('/api/cases/export', {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, */*' },
			body: JSON.stringify(req)
		});
	} catch {
		return { ok: false, error: 'Could not reach the server. Check your connection and try again.' };
	}
	if (!res.ok) {
		const body = await res.json().catch(() => ({}));
		return { ok: false, error: String(body?.message ?? 'Could not export the cases. Please try again.') };
	}
	const count = Number(res.headers.get('x-export-count'));
	const blob = await res.blob();
	const name = fileNameFromDisposition(res.headers.get('content-disposition')) ?? `cases.${exportFormat(req.format).ext}`;
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = name;
	a.style.display = 'none';
	document.body.appendChild(a);
	a.click();
	a.remove();
	// Revoke later: some browsers read the blob after click() returns.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
	return { ok: true, count: Number.isInteger(count) && count >= 0 && res.headers.has('x-export-count') ? count : null };
}
