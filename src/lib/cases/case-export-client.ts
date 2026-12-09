/**
 * Browser side of the Cases export: asks the server for the file and saves it. Resolves to
 * an error message, or null when the download started.
 */
import { exportFormat, fileNameFromDisposition, type CaseExportRequest } from './case-export';

export async function downloadCaseExport(req: CaseExportRequest): Promise<string | null> {
	let res: Response;
	try {
		res = await fetch('/api/cases/export', {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, */*' },
			body: JSON.stringify(req)
		});
	} catch {
		return 'Could not reach the server. Check your connection and try again.';
	}
	if (!res.ok) {
		const body = await res.json().catch(() => ({}));
		return String(body?.message ?? 'Could not export the cases. Please try again.');
	}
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
	return null;
}
