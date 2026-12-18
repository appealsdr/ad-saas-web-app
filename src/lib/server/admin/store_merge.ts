/**
 * Admin "Store merge": fold a duplicate store of the SAME account (the SOURCE) into the store that stays (the SURVIVOR).
 *
 * The situation: the client created a store and granted SP-API access to it; staff later created another store under a
 * different name and the cases were opened against that one. Both are really one Amazon seller account.
 *
 * Staff choose, per merge:
 *   - which value wins for each store field,
 *   - which store's SP-API connection (and its monitoring state) is kept,
 *   - whether Salesforce is updated.
 * Everything that hangs off the source store (documents, case documents, chat, contracts, Amazon monitoring history,
 * upload links…) always moves to the survivor, then the source row is deleted. store_merges is the permanent record.
 *
 * Salesforce:
 *   - survivor has no Store__c, source has one → the survivor ADOPTS the source's Store__c (cases keep pointing at it; nothing to move).
 *   - both have a Store__c → every Case, ServiceContract, Opportunity, Case_Message__c, Required-file and Amazon_Connection_Event__c
 *     pointing at the source's Store__c is re-pointed at the survivor's, chosen field values are written to the survivor's Store__c,
 *     and the old Store__c is renamed "[Merged → …]" and detached from the app (it is never deleted).
 *   - Salesforce is touched only after the local transaction commits, per record, best effort (failures are listed, never rolled back).
 * A customer's case page only works while Case.Store__c equals the app store's sfdc_store_id, so a failed re-point leaves cases
 * hidden until it is repeated — the result lists exactly which records failed.
 */
import type { Sql, TransactionSql } from 'postgres';
import { sql } from '../db';
import { sfdcQuery, sobjectUpdate } from '../salesforce/client';
import { updateSalesforceStore } from '../salesforce/stores';
import { VUID_FIELD } from '../salesforce/vuid';
import { isSalesforceId, soqlString } from '../salesforce/soql';
import { logError, describeError } from '../error_log';
import { recordAudit, type AuditActor } from './audit';
import { ActionError, requireReason } from './actions';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = Sql<any> | TransactionSql<any>;

export const STORE_FIELDS = ['name', 'marketplaces', 'seller_id', 'seller_primary_email', 'store_email', 'business_name', 'country', 'description'] as const;
export type StoreField = (typeof STORE_FIELDS)[number];

/** Local column → Store__c field (same mapping as salesforce/stores.ts). */
const SF_STORE_FIELD: Record<StoreField, string> = {
	name: 'Name', marketplaces: 'Marketplaces__c', seller_id: 'Seller_ID__c', seller_primary_email: 'Seller_Account_Primary_Email__c',
	store_email: 'Store_Email__c', business_name: 'Business_Name__c', country: 'Country__c', description: 'Description__c'
};

export interface MergeStore {
	id: string;
	account_id: string;
	name: string;
	marketplaces: string | null;
	seller_id: string | null;
	seller_primary_email: string | null;
	store_email: string | null;
	business_name: string | null;
	country: string | null;
	description: string | null;
	sfdc_store_id: string | null;
	spapi_status: string;
	spapi_connected_seller_id: string | null;
	spapi_connected_at: Date | string | null;
	spapi_last_error: string | null;
	/** A refresh token is stored (never exposed). */
	has_token: boolean;
	spn_access_granted: boolean | null;
	point_of_contact_id: string | null;
	active_service_contract_id: string | null;
	created_at: Date | string;
}
export interface StoreCounts {
	storeDocuments: number; caseDocuments: number; chatMessages: number; contracts: number; uploadLinks: number; openFindings: number;
}
export interface StoreMergeSide { store: MergeStore; counts: StoreCounts }

export interface StoreMergeChoices {
	/** Which store's value each field takes. Missing field = survivor's. */
	fields: Partial<Record<StoreField, 'survivor' | 'source'>>;
	/** Whose SP-API connection (token, status, Amazon monitoring state) the final store keeps. */
	connection: 'survivor' | 'source';
	salesforce: boolean;
	reason: string | null;
	/** Typed confirmation: the surviving store's name. */
	confirm: string | null;
}

const id15 = (id: string) => id.slice(0, 15);
const sameSf = (a: string | null, b: string | null) => !!a && !!b && id15(a) === id15(b);
const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

export async function loadStoreSide(id: string, db: Db = sql): Promise<StoreMergeSide | null> {
	const run = db as Sql;
	const [store] = await run<MergeStore[]>`
		SELECT id, account_id, name, marketplaces, seller_id, seller_primary_email, store_email, business_name, country, description,
		       sfdc_store_id, spapi_status, spapi_connected_seller_id, spapi_connected_at, spapi_last_error,
		       (spapi_refresh_token IS NOT NULL) AS has_token, spn_access_granted, point_of_contact_id, active_service_contract_id, created_at
		FROM stores WHERE id = ${id}`;
	if (!store) return null;
	const [c] = await run<StoreCounts[]>`
		SELECT (SELECT count(*) FROM store_documents WHERE store_id = ${id})::int AS "storeDocuments",
		       (SELECT count(*) FROM case_documents WHERE store_id = ${id})::int AS "caseDocuments",
		       (SELECT count(*) FROM ai_chat_messages WHERE store_id = ${id})::int AS "chatMessages",
		       ((SELECT count(*) FROM service_contracts WHERE store_id = ${id}) + (SELECT count(*) FROM salesforce_contracts WHERE store_id = ${id}))::int AS contracts,
		       (SELECT count(*) FROM upload_links WHERE store_id = ${id})::int AS "uploadLinks",
		       (SELECT count(*) FROM spapi_issue_findings WHERE store_id = ${id} AND status <> 'resolved')::int AS "openFindings"`;
	return { store, counts: c ?? { storeDocuments: 0, caseDocuments: 0, chatMessages: 0, contracts: 0, uploadLinks: 0, openFindings: 0 } };
}

/** Sensible starting choices for the review form. */
export function defaultStoreChoices(survivor: StoreMergeSide, source: StoreMergeSide): StoreMergeChoices {
	const fields: StoreMergeChoices['fields'] = {};
	for (const f of STORE_FIELDS) fields[f] = !survivor.store[f] && source.store[f] ? 'source' : 'survivor';
	const sConn = survivor.store.spapi_status === 'connected' && survivor.store.has_token;
	const tConn = source.store.spapi_status === 'connected' && source.store.has_token;
	return {
		fields,
		connection: !sConn && tConn ? 'source' : 'survivor',
		salesforce: !!source.store.sfdc_store_id,
		reason: null,
		confirm: null
	};
}

export interface Validation { errors: string[]; warnings: string[] }

/** Pure rules: every blocking problem is listed so staff can fix them all at once. */
export function validateStoreMerge(survivor: StoreMergeSide, source: StoreMergeSide, c: StoreMergeChoices): Validation {
	const errors: string[] = [];
	const warnings: string[] = [];
	const S = survivor.store;
	const T = source.store;
	if (S.id === T.id) errors.push('Choose two different stores.');
	if (S.account_id !== T.account_id) errors.push('Both stores must belong to the same account. Merge the accounts first (Accounts → Account merge).');

	for (const [f, v] of Object.entries(c.fields)) {
		if (!(STORE_FIELDS as readonly string[]).includes(f) || (v !== 'survivor' && v !== 'source')) errors.push(`Invalid choice for ${f}.`);
	}
	if (c.connection !== 'survivor' && c.connection !== 'source') errors.push('Invalid SP-API connection choice.');
	if (c.connection === 'source' && !T.has_token) errors.push('The store being merged has no SP-API connection to keep.');
	if (c.fields.name === 'source' && !T.name.trim()) errors.push('The chosen store name is empty.');

	if ((c.confirm ?? '').trim().toLowerCase() !== S.name.trim().toLowerCase()) {
		errors.push(`Type the final store's name ("${S.name}") to confirm.`);
	}

	// Warnings (not blocking)
	if (S.seller_id && T.seller_id && norm(S.seller_id) !== norm(T.seller_id)) {
		warnings.push(`The stores have different seller IDs (${S.seller_id} vs ${T.seller_id}). Make sure they are the same Amazon seller account.`);
	}
	if (S.spapi_connected_seller_id && T.spapi_connected_seller_id && norm(S.spapi_connected_seller_id) !== norm(T.spapi_connected_seller_id)) {
		warnings.push('The two stores are connected to different Amazon seller accounts — they may not be the same store.');
	}
	const bothConnected = S.has_token && T.has_token;
	if (bothConnected) {
		warnings.push(`Both stores have an SP-API connection. Only the ${c.connection === 'source' ? 'merged store\'s' : 'final store\'s'} connection is kept; the other one's tokens and Amazon monitoring state are discarded.`);
	}
	if (c.connection === 'source' && !bothConnected) warnings.push('The final store takes over the merged store\'s SP-API connection.');

	const sfBoth = !!S.sfdc_store_id && !!T.sfdc_store_id && !sameSf(S.sfdc_store_id, T.sfdc_store_id);
	if (sameSf(S.sfdc_store_id, T.sfdc_store_id)) errors.push('Both stores point at the same Salesforce store — fix the link on one of them first.');
	if (sfBoth && !c.salesforce) {
		warnings.push('Salesforce is not being updated: the cases and contracts stay on the old Salesforce store, so they will NOT show on the final store in the app until they are re-pointed in Salesforce.');
	}
	if (c.salesforce && !T.sfdc_store_id) warnings.push('The merged store is not in Salesforce; there is nothing to re-point there.');
	if (!c.salesforce && !S.sfdc_store_id && T.sfdc_store_id) {
		warnings.push('The final store is not in Salesforce yet. It will take over the merged store\'s Salesforce link locally, but Salesforce itself will not be updated (the Store__c back-reference keeps the old id).');
	}
	if (source.counts.caseDocuments || source.counts.storeDocuments) {
		warnings.push(`${source.counts.storeDocuments + source.counts.caseDocuments} document(s) move to the final store.`);
	}
	return { errors, warnings };
}

export interface SfObjectResult { object: string; field: string; moved: number; failed: { id: string; error: string }[]; skipped?: string }
export interface StoreMergeResult {
	mergeId: string;
	moved: Record<string, number>;
	salesforce: { attempted: boolean; adopted: boolean; storeUpdated: boolean; retired: boolean; objects: SfObjectResult[]; failedCount: number; note?: string };
}

interface Ctx { actor: AuditActor; ip?: string | null }

/** Monitoring tables whose rows describe ONE seller authorization: they follow the SP-API connection that is kept. */
const CONNECTION_OWNED = ['store_amazon_health', 'spapi_subscriptions', 'spapi_report_requests', 'spapi_snapshots'] as const;
/** Plain history/ownership tables: always moved to the survivor. */
const MOVE_ALWAYS = [
	'store_documents', 'case_documents', 'ai_chat_messages', 'upload_links', 'service_contracts', 'salesforce_contracts',
	'custom_subscription_requests', 'spapi_connection_events', 'spapi_notifications', 'spapi_monitor_changes', 'job_runs'
] as const;

export async function mergeStores(ctx: Ctx, accountId: string, survivorId: string, sourceId: string, c: StoreMergeChoices): Promise<StoreMergeResult> {
	const why = requireReason(c.reason);
	if (survivorId === sourceId) throw new ActionError('Choose two different stores.', 422);

	const [s0, t0] = await Promise.all([loadStoreSide(survivorId), loadStoreSide(sourceId)]);
	if (!s0 || !t0) throw new ActionError('Store not found.', 404);
	if (s0.store.account_id !== accountId || t0.store.account_id !== accountId) throw new ActionError('Store not found.', 404);
	const pre = validateStoreMerge(s0, t0, c);
	if (pre.errors.length) throw new ActionError(pre.errors.join(' '), 422);

	const moved: Record<string, number> = {};
	let mergeId = '';
	let survivor = s0.store;
	let source = t0.store;
	let adoptSf = false;

	try {
		await sql.begin(async (tx) => {
			// Serialise concurrent merges touching either store, then re-validate against the locked, current state.
			await tx`SELECT id FROM stores WHERE id IN (${survivorId}, ${sourceId}) ORDER BY id FOR UPDATE`;
			const [s, t] = await Promise.all([loadStoreSide(survivorId, tx), loadStoreSide(sourceId, tx)]);
			if (!s || !t) throw new ActionError('Store not found.', 404);
			const v = validateStoreMerge(s, t, c);
			if (v.errors.length) throw new ActionError(v.errors.join(' '), 422);
			survivor = s.store;
			source = t.store;
			adoptSf = !survivor.sfdc_store_id && !!source.sfdc_store_id;

			// Snapshot BEFORE anything changes (tokens are never copied).
			const [snap] = await tx<Record<string, unknown>[]>`
				SELECT id, account_id, name, marketplaces, seller_id, seller_primary_email, store_email, business_name, country, description,
				       sfdc_store_id, spapi_status, spapi_connected_seller_id, spapi_connected_at, spapi_last_error, spn_access_granted,
				       point_of_contact_id, active_service_contract_id, created_by, created_at FROM stores WHERE id = ${sourceId}`;

			// 1. Free the Salesforce link on the source first (sfdc_store_id is UNIQUE), then give it to the survivor if it had none.
			if (adoptSf) {
				await tx`UPDATE stores SET sfdc_store_id = NULL WHERE id = ${sourceId}`;
				await tx`UPDATE stores SET sfdc_store_id = ${source.sfdc_store_id} WHERE id = ${survivorId}`;
			}

			// 2. Field values chosen from the source.
			const patch: Record<string, string | null> = {};
			for (const f of STORE_FIELDS) if (c.fields[f] === 'source') patch[f] = source[f] ?? null;
			const cols = Object.keys(patch);
			if (cols.length) await tx`UPDATE stores SET ${tx(patch, ...cols)} WHERE id = ${survivorId}`;

			// 3. SP-API connection + the monitoring state that belongs to it.
			if (c.connection === 'source') {
				await tx`
					UPDATE stores t SET spapi_status = s.spapi_status, spapi_refresh_token = s.spapi_refresh_token,
					       spapi_access_token = s.spapi_access_token, spapi_access_token_expires_at = s.spapi_access_token_expires_at,
					       spapi_connected_seller_id = s.spapi_connected_seller_id, spapi_connected_at = s.spapi_connected_at,
					       spapi_last_error = s.spapi_last_error, spapi_callback_params = s.spapi_callback_params
					FROM stores s WHERE s.id = ${sourceId} AND t.id = ${survivorId}`;
				for (const table of CONNECTION_OWNED) {
					await tx`DELETE FROM ${tx(table)} WHERE store_id = ${survivorId}`;
					const rows = await tx`UPDATE ${tx(table)} SET store_id = ${survivorId} WHERE store_id = ${sourceId} RETURNING 1`;
					moved[table] = rows.length;
				}
			} else {
				// The source's connection is dropped with the source row; its monitoring state is discarded with it.
				for (const table of CONNECTION_OWNED) {
					const rows = await tx`DELETE FROM ${tx(table)} WHERE store_id = ${sourceId} RETURNING 1`;
					moved[`${table} (discarded)`] = rows.length;
				}
			}
			// SPN access: the client's confirmation counts if either store has it.
			if (source.spn_access_granted === true && survivor.spn_access_granted !== true) {
				await tx`
					UPDATE stores t SET spn_access_granted = s.spn_access_granted, spn_access_updated_at = s.spn_access_updated_at, spn_access_updated_by = s.spn_access_updated_by
					FROM stores s WHERE s.id = ${sourceId} AND t.id = ${survivorId}`;
			}
			if (!survivor.point_of_contact_id && source.point_of_contact_id) {
				await tx`UPDATE stores SET point_of_contact_id = ${source.point_of_contact_id} WHERE id = ${survivorId}`;
			}
			if (!survivor.active_service_contract_id && source.active_service_contract_id) {
				await tx`UPDATE stores SET active_service_contract_id = ${source.active_service_contract_id} WHERE id = ${survivorId}`;
			}

			// 4. Open findings: skip the ones that would duplicate an active finding on the survivor (the source's own go with it).
			const f = await tx`
				UPDATE spapi_issue_findings x SET store_id = ${survivorId}
				WHERE x.store_id = ${sourceId}
				  AND (x.status = 'resolved' OR NOT EXISTS (
				        SELECT 1 FROM spapi_issue_findings y WHERE y.store_id = ${survivorId} AND y.status <> 'resolved'
				          AND y.issue_type = x.issue_type AND y.subject_key = x.subject_key))
				RETURNING 1`;
			moved.spapi_issue_findings = f.length;

			// 5. Everything else follows the survivor.
			for (const table of MOVE_ALWAYS) {
				const rows = await tx`UPDATE ${tx(table)} SET store_id = ${survivorId} WHERE store_id = ${sourceId} RETURNING 1`;
				moved[table] = rows.length;
			}
			// Contracts carry a copy of the Salesforce store id too; it follows the store only when Salesforce is being re-pointed
			// (otherwise Salesforce still says the old id and the copy must stay truthful).
			const finalSf = adoptSf ? source.sfdc_store_id : survivor.sfdc_store_id;
			if (finalSf && c.salesforce) {
				await tx`UPDATE service_contracts SET sfdc_store_id = ${finalSf} WHERE store_id = ${survivorId} AND sfdc_store_id IS DISTINCT FROM ${finalSf}`;
				await tx`UPDATE salesforce_contracts SET sfdc_store_id = ${finalSf} WHERE store_id = ${survivorId} AND sfdc_store_id IS DISTINCT FROM ${finalSf}`;
			}

			// 6. Pending SP-API OAuth handoffs for the source can no longer be completed; retire the source.
			await tx`DELETE FROM spapi_oauth_states WHERE store_id = ${sourceId}`;
			const gone = await tx`DELETE FROM stores WHERE id = ${sourceId} AND account_id = ${accountId} RETURNING 1`;
			if (gone.length !== 1) throw new ActionError('The merged store could not be retired.', 409);

			const choices = { fields: c.fields, connection: c.connection, salesforce: c.salesforce };
			const [row] = await tx<{ id: string }[]>`
				INSERT INTO store_merges (account_id, survivor_store_id, source_store_id, source_sfdc_store_id, actor_ref, reason, choices, source_snapshot, moved)
				VALUES (${accountId}, ${survivorId}, ${sourceId}, ${source.sfdc_store_id}, ${ctx.actor.ref}, ${why},
				        ${tx.json(choices as never)}, ${tx.json(snap as never)}, ${tx.json(moved as never)})
				RETURNING id`;
			mergeId = row.id;
			await recordAudit({
				actor: ctx.actor, action: 'store.merge', targetType: 'store', targetId: survivorId, targetAccountId: accountId,
				outcome: 'success', reason: why, ip: ctx.ip,
				metadata: { sourceStoreId: sourceId, sourceName: source.name, mergeId, connection: c.connection, moved }
			}, tx);
		});
	} catch (e) {
		if (e instanceof ActionError) throw e;
		const d = describeError(e);
		await logError({ source: 'admin.store_merge', operation: 'local_merge', accountId, errorMessage: d.errorMessage, stack: d.stack, context: { survivorId, sourceId } });
		throw new ActionError('The merge could not be completed. Nothing was changed.', 502);
	}

	const sf = await updateSalesforce(c, accountId, survivor, source, adoptSf);
	if (sf.attempted) {
		await sql`UPDATE store_merges SET sf_result = ${sql.json(sf as never)} WHERE id = ${mergeId}`.catch(() => undefined);
		for (const o of sf.objects) {
			for (const f of o.failed) await logError({ source: 'admin.store_merge', operation: 'sf_repoint', severity: 'warn', accountId, sfdcObject: o.object, errorMessage: `${o.object} ${f.id}: ${f.error}` });
		}
	}
	return { mergeId, moved, salesforce: sf };
}

/** Objects that look up Store__c, and the lookup field to re-point. Missing objects/fields in an org are skipped, not failed. */
const SF_CHILDREN: { object: string; field: string }[] = [
	{ object: 'Case', field: 'Store__c' },
	{ object: 'ServiceContract', field: 'Store__c' },
	{ object: 'Opportunity', field: 'Store__c' },
	{ object: 'Case_Message__c', field: 'Store__c' },
	{ object: 'Required_File__c', field: 'Store__c' },
	{ object: 'Amazon_Connection_Event__c', field: 'Store__c' }
];

async function updateSalesforce(c: StoreMergeChoices, accountId: string, survivor: MergeStore, source: MergeStore, adopted: boolean): Promise<StoreMergeResult['salesforce']> {
	const none = (note: string) => ({ attempted: false, adopted, storeUpdated: false, retired: false, objects: [] as SfObjectResult[], failedCount: 0, note });
	if (!c.salesforce) return none('Not requested.');
	if (!source.sfdc_store_id) return none('The merged store was not in Salesforce.');
	const sfSource = source.sfdc_store_id;
	if (!isSalesforceId(sfSource)) return none('The merged store has an invalid Salesforce id.');

	const objects: SfObjectResult[] = [];
	let failedCount = 0;
	let storeUpdated = false;
	let retired = false;

	// Chosen field values (and the back-reference to the app's store id) go onto the Store__c that stays.
	const sfFinal = adopted ? sfSource : survivor.sfdc_store_id;
	if (sfFinal && isSalesforceId(sfFinal)) {
		const body: Record<string, unknown> = { [VUID_FIELD]: survivor.id };
		for (const f of STORE_FIELDS) if (c.fields[f] === 'source') body[SF_STORE_FIELD[f]] = source[f] ?? null;
		try { await sobjectUpdate('Store__c', sfFinal, body); storeUpdated = true; }
		catch (e) {
			// A field-level problem must not block the re-pointing; retry without the field values and just keep the back-reference.
			const first = describeError(e).errorMessage;
			const upd = await updateSalesforceStore(sfFinal, {}, { accountId, localStoreId: survivor.id });
			objects.push({ object: 'Store__c', field: 'fields', moved: 0, failed: [{ id: sfFinal, error: first }] });
			failedCount++;
			storeUpdated = upd.ok;
		}
	}

	if (adopted || !survivor.sfdc_store_id || sameSf(survivor.sfdc_store_id, sfSource)) {
		// The survivor now owns the very Store__c the cases already point at: nothing to re-point.
		return { attempted: true, adopted, storeUpdated, retired, objects, failedCount, note: adopted ? 'The final store took over the merged store\'s Salesforce store; cases did not need to move.' : undefined };
	}

	const target = survivor.sfdc_store_id;
	for (const child of SF_CHILDREN) {
		const res: SfObjectResult = { object: child.object, field: child.field, moved: 0, failed: [] };
		let ids: string[] = [];
		try {
			const q = await sfdcQuery<{ Id: string }>(`SELECT Id FROM ${child.object} WHERE ${child.field} = ${soqlString(sfSource)}`, { paginate: true });
			ids = q.records.map((r) => r.Id);
		} catch (e) {
			// Object/field not present in this org (or not readable): nothing to move there.
			res.skipped = describeError(e).errorMessage.slice(0, 200);
			objects.push(res);
			continue;
		}
		for (const id of ids) {
			try { await sobjectUpdate(child.object, id, { [child.field]: target }); res.moved++; }
			catch (e) { res.failed.push({ id, error: describeError(e).errorMessage }); }
		}
		failedCount += res.failed.length;
		objects.push(res);
	}

	// Retire the old Store__c only when everything left it; it is renamed and detached from the app, never deleted.
	if (failedCount === 0) {
		try {
			await sobjectUpdate('Store__c', sfSource, { Name: `[Merged → ${survivor.name}] ${source.name}`.slice(0, 80), [VUID_FIELD]: null });
			retired = true;
		} catch (e) {
			objects.push({ object: 'Store__c', field: 'retire', moved: 0, failed: [{ id: sfSource, error: describeError(e).errorMessage }] });
			failedCount++;
		}
	}
	return {
		attempted: true, adopted, storeUpdated, retired, objects, failedCount,
		note: failedCount ? `Some Salesforce records could not be re-pointed; cases on them stay hidden in the app until fixed. The old Store__c ${sfSource} was left as is.` : undefined
	};
}
