/**
 * Custom subscription pricing requests (account level). A request creates a Salesforce Opportunity; the
 * form stays locked while that Opportunity is open, or won with a contract that has not ended.
 */
import { sql } from './db';
import { logError, describeError } from './error_log';
import { createCustomSubscriptionOpportunity, opportunityOutcome, hasOpenSubscriptionOpportunity } from './salesforce/opportunities';
import { CUSTOM_TERMS, MAX_CASES_PER_MONTH, MAX_NEEDS_LENGTH, type CustomSubscriptionState } from '../custom-subscription';

const SOURCE = 'custom_subscription';
/** A claim with no Opportunity after this long belongs to a submit that died part-way. */
const STALE_CLAIM_MINUTES = 5;

export class CustomSubscriptionError extends Error {
	constructor(message: string, readonly status: 400 | 409 | 502 = 400) { super(message); }
}

async function salesforceIds(accountId: string, userId: string) {
	const [r] = await sql<{ name: string; sfdc_account_id: string | null; sfdc_contact_id: string | null }[]>`
		SELECT a.name, a.sfdc_account_id,
		       COALESCE(u.sfdc_contact_id, (SELECT ac.sfdc_contact_id FROM account_contacts ac WHERE ac.account_id = a.id AND ac.user_id = u.id LIMIT 1)) AS sfdc_contact_id
		FROM accounts a JOIN users u ON u.account_id = a.id
		WHERE a.id = ${accountId} AND u.id = ${userId}`;
	return r ?? null;
}

/** For page loads: null (the box is hidden) when the state cannot be read, e.g. migration 047 has not run yet. */
export async function loadCustomSubscriptionState(accountId: string, userId: string): Promise<CustomSubscriptionState | null> {
	try {
		return await getCustomSubscriptionState(accountId, userId);
	} catch (e) {
		const d = describeError(e);
		await logError({ source: SOURCE, operation: 'load_state', accountId, userId, errorMessage: d.errorMessage, stack: d.stack });
		return null;
	}
}

export async function getCustomSubscriptionState(accountId: string, userId: string): Promise<CustomSubscriptionState> {
	await sql`DELETE FROM custom_subscription_requests
		WHERE account_id = ${accountId} AND closed_at IS NULL AND sfdc_opportunity_id IS NULL
		  AND requested_at < now() - make_interval(mins => ${STALE_CLAIM_MINUTES})`;
	const [open] = await sql<{ id: string; sfdc_opportunity_id: string | null; requested_at: Date }[]>`
		SELECT id, sfdc_opportunity_id, requested_at FROM custom_subscription_requests
		WHERE account_id = ${accountId} AND closed_at IS NULL`;
	if (open) {
		const requestedAt = open.requested_at.toISOString();
		if (!open.sfdc_opportunity_id) return { status: 'requested', requestedAt };
		try {
			const outcome = await opportunityOutcome(open.sfdc_opportunity_id);
			if (outcome !== 'over') return { status: outcome === 'won' ? 'agreed' : 'requested', requestedAt };
		} catch (e) {
			// Salesforce unreachable: stay locked rather than risk a second Opportunity.
			await logError({ source: SOURCE, operation: 'check_opportunity', accountId, userId, errorMessage: describeError(e).errorMessage });
			return { status: 'requested', requestedAt };
		}
		await sql`UPDATE custom_subscription_requests SET closed_at = now() WHERE id = ${open.id}`;
	}
	const ids = await salesforceIds(accountId, userId);
	if (!ids?.sfdc_account_id || !ids.sfdc_contact_id) return { status: 'unlinked' };
	try {
		if (await hasOpenSubscriptionOpportunity(ids.sfdc_account_id)) return { status: 'requested', requestedAt: null };
	} catch (e) {
		// Show the form; submitting checks again and fails if Salesforce is still unreachable.
		await logError({ source: SOURCE, operation: 'find_open_opportunity', accountId, userId, errorMessage: describeError(e).errorMessage });
	}
	return { status: 'available' };
}

export interface CustomSubscriptionRequest {
	storeId: string | null;
	termMonths: number;
	casesPerMonth: number | null;
	phone: string;
	bestTime: string;
	needs: string;
}

export function parseCustomSubscriptionRequest(body: unknown): CustomSubscriptionRequest {
	const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
	const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
	const termMonths = Number(b.termMonths);
	if (!(CUSTOM_TERMS as readonly number[]).includes(termMonths)) throw new CustomSubscriptionError('Choose a contract term.');
	const needs = typeof b.needs === 'string' ? b.needs.trim() : '';
	if (!needs) throw new CustomSubscriptionError('Tell us what you need covered.');
	if (needs.length > MAX_NEEDS_LENGTH) throw new CustomSubscriptionError(`Keep the description under ${MAX_NEEDS_LENGTH} characters.`);
	const rawCases = b.casesPerMonth === '' || b.casesPerMonth == null ? null : Number(b.casesPerMonth);
	if (rawCases !== null && (!Number.isInteger(rawCases) || rawCases < 0 || rawCases > MAX_CASES_PER_MONTH)) {
		throw new CustomSubscriptionError('Expected cases per month must be a whole number.');
	}
	return {
		storeId: text(b.storeId, 64) || null,
		termMonths,
		casesPerMonth: rawCases,
		phone: text(b.phone, 40),
		bestTime: text(b.bestTime, 120),
		needs
	};
}

export async function requestCustomSubscription(
	accountId: string,
	user: { id: string; email: string; displayName?: string | null },
	input: CustomSubscriptionRequest
): Promise<void> {
	const context = { userId: user.id, accountId };
	let store: { id: string; name: string; sfdc_store_id: string | null } | null = null;
	if (input.storeId) {
		// Compared as text so a malformed id is "not found" rather than a database error.
		[store] = await sql<{ id: string; name: string; sfdc_store_id: string | null }[]>`
			SELECT id, name, sfdc_store_id FROM stores WHERE id::text = ${input.storeId} AND account_id = ${accountId}`;
		if (!store) throw new CustomSubscriptionError('That store is not on your account.');
	}

	const state = await getCustomSubscriptionState(accountId, user.id);
	if (state.status === 'unlinked') throw new CustomSubscriptionError('Your account is still being set up. Please try again later.', 409);
	if (state.status !== 'available') throw new CustomSubscriptionError('A custom pricing request is already in progress.', 409);
	const ids = (await salesforceIds(accountId, user.id))!;

	const [claim] = await sql<{ id: string }[]>`
		INSERT INTO custom_subscription_requests (account_id, requested_by, store_id, term_months)
		VALUES (${accountId}, ${user.id}, ${store?.id ?? null}, ${input.termMonths})
		ON CONFLICT (account_id) WHERE closed_at IS NULL DO NOTHING
		RETURNING id`;
	if (!claim) throw new CustomSubscriptionError('A custom pricing request is already in progress.', 409);

	let opportunityId: string;
	try {
		if (await hasOpenSubscriptionOpportunity(ids.sfdc_account_id!)) {
			throw new CustomSubscriptionError('A custom pricing request is already in progress.', 409);
		}
		const [counts] = await sql<{ contracts: number; stores: number }[]>`
			SELECT (SELECT count(*) FROM service_contracts WHERE account_id = ${accountId})::int AS contracts,
			       (SELECT count(*) FROM stores WHERE account_id = ${accountId})::int AS stores`;
		const description = [
			'Custom subscription pricing requested from the web app.',
			'',
			`Requested by: ${user.displayName || user.email} <${user.email}>`,
			`Phone: ${input.phone || 'not given'}`,
			`Best time to contact: ${input.bestTime || 'not given'}`,
			`Store: ${store ? store.name : `All stores (${counts.stores})`}`,
			`Term: ${input.termMonths} months`,
			`Expected cases per month: ${input.casesPerMonth ?? 'not given'}`,
			'',
			'What the client needs:',
			input.needs
		].join('\n');
		opportunityId = await createCustomSubscriptionOpportunity(
			{
				sfdcAccountId: ids.sfdc_account_id!,
				sfdcContactId: ids.sfdc_contact_id!,
				sfdcStoreId: store?.sfdc_store_id ?? null,
				accountName: ids.name,
				existingClient: counts.contracts > 0,
				termMonths: input.termMonths,
				description
			},
			context
		);
	} catch (e) {
		await sql`DELETE FROM custom_subscription_requests WHERE id = ${claim.id}`;
		if (e instanceof CustomSubscriptionError) throw e;
		const d = describeError(e);
		await logError({ source: SOURCE, operation: 'create_opportunity', ...context, sfdcObject: 'Opportunity', errorMessage: d.errorMessage, stack: d.stack });
		throw new CustomSubscriptionError('We could not send your request. Please try again.', 502);
	}
	await sql`UPDATE custom_subscription_requests SET sfdc_opportunity_id = ${opportunityId} WHERE id = ${claim.id}`;
}
