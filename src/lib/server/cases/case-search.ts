/**
 * The part of the Cases search the browser cannot do: case descriptions and case messages. SOQL cannot filter
 * long text fields, so the text is read for the user's own cases and matched here, kept for a minute so that
 * typing does not query Salesforce on every key.
 */
import { sfdcQuery } from '$lib/server/salesforce/client';
import { chunk, isSalesforceId, soqlList } from '$lib/server/salesforce/soql';
import { htmlToText } from '$lib/server/sanitize';
import { logError, describeError } from '$lib/server/error_log';

export const MIN_TEXT_QUERY = 2;
const TTL_MS = 60_000;
const MAX_CACHED = 200;

const cache = new Map<string, { at: number; key: string; text: Promise<Map<string, string>> }>();

async function readText(caseIds: string[]): Promise<Map<string, string>> {
	const text = new Map<string, string>();
	const add = (id: string, value: string | null) => {
		if (value) text.set(id, `${text.get(id) ?? ''}\n${htmlToText(value).toLowerCase()}`);
	};
	await Promise.all(
		chunk(caseIds).map(async (ids) => {
			const [cases, messages] = await Promise.all([
				sfdcQuery<{ Id: string; Description: string | null }>(
					`SELECT Id, Description FROM Case WHERE Id IN (${soqlList(ids)})`,
					{ paginate: true }
				),
				sfdcQuery<{ Case__c: string; Message_Body__c: string | null }>(
					`SELECT Case__c, Message_Body__c FROM Case_Message__c WHERE Case__c IN (${soqlList(ids)})`,
					{ paginate: true }
				)
			]);
			for (const c of cases.records) add(c.Id, c.Description);
			for (const m of messages.records) add(m.Case__c, m.Message_Body__c);
		})
	);
	return text;
}

/**
 * Which of `caseIds` mention `query` in the description or a message. `caseIds` must be the user's visible
 * cases, derived on the server. Never throws: the field search still works without it.
 */
export async function matchCaseText(userId: string, accountId: string, caseIds: string[], query: string): Promise<Set<string>> {
	const q = query.trim().toLowerCase();
	const ids = caseIds.filter(isSalesforceId);
	if (q.length < MIN_TEXT_QUERY || ids.length === 0) return new Set();
	const key = [...ids].sort().join(',');
	let entry = cache.get(userId);
	if (!entry || entry.key !== key || Date.now() - entry.at > TTL_MS) {
		entry = { at: Date.now(), key, text: readText(ids) };
		cache.delete(userId);
		cache.set(userId, entry);
		if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
	}
	try {
		const text = await entry.text;
		return new Set(ids.filter((id) => text.get(id)?.includes(q)));
	} catch (e) {
		cache.delete(userId);
		const d = describeError(e);
		await logError({ source: 'cases.search', operation: 'read_text', userId, accountId, errorMessage: d.errorMessage, stack: d.stack });
		return new Set();
	}
}
