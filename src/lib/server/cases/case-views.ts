/**
 * Saved Cases views (table case_views). Tenant rule: every query is scoped to the
 * user's account. A personal view is visible to its creator only; a shared view to
 * the whole account. Only the creator can change or delete a view.
 */
import { sql } from '$lib/server/db';
import {
	MAX_VIEWS_PER_USER,
	type CaseColumnId,
	type CaseView,
	type CaseViewInput
} from '$lib/cases/case-views';
import { normalizeStatusGroups } from '$lib/cases/case-status';

interface Row {
	id: string;
	created_by: string | null;
	name: string;
	scope: 'personal' | 'shared';
	record_types: string[];
	statuses: string[];
	sf_statuses: string[];
	columns: string[];
	layout: 'table' | 'split';
}

/** text[] parameter (explicit type so an empty array works). */
const TEXT_ARRAY = 1009;

function toView(r: Row, userId: string): CaseView {
	return {
		id: r.id,
		name: r.name,
		kind: r.scope,
		recordTypes: r.record_types,
		// Rows saved before the five status groups carry old ids ("waiting", "resolved").
		statuses: normalizeStatusGroups(r.statuses),
		sfStatuses: r.sf_statuses ?? [],
		columns: r.columns as CaseColumnId[],
		layout: r.layout,
		editable: r.created_by === userId
	};
}

export async function accountIdForUser(userId: string): Promise<string | null> {
	const [u] = await sql<{ account_id: string | null }[]>`SELECT account_id FROM users WHERE id = ${userId} LIMIT 1`;
	return u?.account_id ?? null;
}

export async function listCaseViews(accountId: string, userId: string): Promise<CaseView[]> {
	const rows = await sql<Row[]>`
		SELECT id, created_by, name, scope, record_types, statuses, sf_statuses, columns, layout FROM case_views
		WHERE account_id = ${accountId} AND (scope = 'shared' OR created_by = ${userId})
		ORDER BY created_at, id
	`;
	return rows.map((r) => toView(r, userId));
}

export type SaveResult = { ok: true; view: CaseView } | { ok: false; status: number; error: string };

export async function createCaseView(accountId: string, userId: string, input: CaseViewInput): Promise<SaveResult> {
	const [{ n }] = await sql<{ n: number }[]>`
		SELECT count(*)::int AS n FROM case_views WHERE account_id = ${accountId} AND created_by = ${userId}
	`;
	if (n >= MAX_VIEWS_PER_USER) {
		return { ok: false, status: 409, error: `You can have up to ${MAX_VIEWS_PER_USER} views. Delete one to add another.` };
	}
	const [row] = await sql<Row[]>`
		INSERT INTO case_views (account_id, created_by, name, scope, record_types, statuses, sf_statuses, columns, layout)
		VALUES (${accountId}, ${userId}, ${input.name}, ${input.scope}, ${sql.array(input.recordTypes, TEXT_ARRAY)}, ${sql.array(input.statuses, TEXT_ARRAY)}, ${sql.array(input.sfStatuses, TEXT_ARRAY)}, ${sql.array(input.columns, TEXT_ARRAY)}, ${input.layout})
		RETURNING id, created_by, name, scope, record_types, statuses, sf_statuses, columns, layout
	`;
	return { ok: true, view: toView(row, userId) };
}

export async function updateCaseView(accountId: string, userId: string, id: string, input: CaseViewInput): Promise<SaveResult> {
	const [row] = await sql<Row[]>`
		UPDATE case_views
		SET name = ${input.name}, scope = ${input.scope}, record_types = ${sql.array(input.recordTypes, TEXT_ARRAY)},
		    statuses = ${sql.array(input.statuses, TEXT_ARRAY)}, sf_statuses = ${sql.array(input.sfStatuses, TEXT_ARRAY)}, columns = ${sql.array(input.columns, TEXT_ARRAY)}, layout = ${input.layout}, updated_at = now()
		WHERE id = ${id} AND account_id = ${accountId} AND created_by = ${userId}
		RETURNING id, created_by, name, scope, record_types, statuses, sf_statuses, columns, layout
	`;
	return row ? { ok: true, view: toView(row, userId) } : { ok: false, status: 404, error: 'View not found.' };
}

export async function deleteCaseView(accountId: string, userId: string, id: string): Promise<boolean> {
	const rows = await sql`
		DELETE FROM case_views WHERE id = ${id} AND account_id = ${accountId} AND created_by = ${userId} RETURNING id
	`;
	return rows.length > 0;
}
