/**
 * Salesforce Opportunity for a custom subscription pricing request.
 *
 * The app only CREATES it; price, products, stages and the contract are handled by sales in Salesforce.
 * Amount, price book, Opener and Closer are deliberately left empty.
 */
import { sobjectCreate, sobjectUpdate, sfdcQuery } from './client';
import { CONTRACT_TYPE_FIELD } from './contracts';
import { isSalesforceId, soqlString } from './soql';
import { logError } from '../error_log';

// ── SF API values — tweak if your org uses different ones ──
/** The org's first stage; it has no "New" stage. */
const NEW_STAGE = 'Meeting Booked';
const LEAD_SOURCE = 'Website';
const NAME_MAX = 120;
const CLOSE_DATE_DAYS = 30;

export interface CustomOpportunityInput {
	sfdcAccountId: string;
	sfdcContactId: string;
	sfdcStoreId: string | null;
	accountName: string;
	existingClient: boolean;
	termMonths: number;
	description: string;
}

/** Owner = the Account's owner, so the request lands with whoever already looks after the client. */
async function accountOwnerId(sfdcAccountId: string): Promise<string | null> {
	try {
		const res = await sfdcQuery<{ OwnerId: string; Owner: { IsActive: boolean } | null }>(
			`SELECT OwnerId, Owner.IsActive FROM Account WHERE Id = ${soqlString(sfdcAccountId)} LIMIT 1`
		);
		const a = res.records[0];
		return a?.Owner?.IsActive ? a.OwnerId : null;
	} catch {
		return null; // Salesforce then assigns the integration user
	}
}

/** Creates the Opportunity and returns its Id. Throws when Salesforce rejects it. */
export async function createCustomSubscriptionOpportunity(
	input: CustomOpportunityInput,
	context: { userId?: string; accountId?: string } = {},
	now: Date = new Date()
): Promise<string> {
	const day = now.toISOString().slice(0, 10);
	const suffix = ` Custom Subscription ${day}`;
	const ownerId = await accountOwnerId(input.sfdcAccountId);
	const created = await sobjectCreate('Opportunity', {
		Name: input.accountName.slice(0, NAME_MAX - suffix.length) + suffix,
		AccountId: input.sfdcAccountId,
		ContactId: input.sfdcContactId,
		StageName: NEW_STAGE,
		CloseDate: new Date(now.getTime() + CLOSE_DATE_DAYS * 86_400_000).toISOString().slice(0, 10),
		Type: input.existingClient ? 'Existing Business' : 'New Business',
		LeadSource: LEAD_SOURCE,
		Terms__c: input.termMonths,
		Description: input.description,
		...(input.sfdcStoreId ? { Store__c: input.sfdcStoreId } : {}),
		...(ownerId ? { OwnerId: ownerId } : {})
	});
	if (!created.success) throw new Error(`Salesforce Opportunity create returned success=false: ${JSON.stringify(created.errors)}`);

	// Written AFTER the insert: the before-save flow Opportunity_Set_Contract_Type derives the type from the
	// price book and would overwrite a value sent with the insert. The request stands even if this fails.
	try {
		await sobjectUpdate('Opportunity', created.id, { [CONTRACT_TYPE_FIELD]: 'Subscription' });
	} catch (e) {
		await logError({
			source: 'salesforce.opportunities',
			operation: 'set_contract_type',
			userId: context.userId,
			accountId: context.accountId,
			sfdcObject: 'Opportunity',
			errorMessage: e instanceof Error ? e.message : String(e),
			context: { sfdcOpportunityId: created.id }
		});
	}
	return created.id;
}

/**
 * Where a request's Opportunity stands.
 *  open  — still being negotiated
 *  won   — Closed Won and its contract has not ended (or is not created yet)
 *  over  — lost, deleted, or won and its contract has ended: the client may ask again
 */
export async function opportunityOutcome(sfdcOpportunityId: string, now: Date = new Date()): Promise<'open' | 'won' | 'over'> {
	if (!isSalesforceId(sfdcOpportunityId)) return 'over';
	const res = await sfdcQuery<{ IsClosed: boolean; IsWon: boolean }>(
		`SELECT IsClosed, IsWon FROM Opportunity WHERE Id = ${soqlString(sfdcOpportunityId)} LIMIT 1`
	);
	const o = res.records[0];
	if (!o) return 'over';
	if (!o.IsClosed) return 'open';
	if (!o.IsWon) return 'over';
	const contracts = await sfdcQuery<{ EndDate: string | null }>(
		`SELECT EndDate FROM ServiceContract WHERE Opportunity__c = ${soqlString(sfdcOpportunityId)}`
	);
	const today = now.toISOString().slice(0, 10);
	const ended = contracts.records.length > 0 && contracts.records.every((c) => !!c.EndDate && c.EndDate < today);
	return ended ? 'over' : 'won';
}

/** An open subscription Opportunity on the account, including one that sales opened in Salesforce. */
export async function hasOpenSubscriptionOpportunity(sfdcAccountId: string): Promise<boolean> {
	if (!isSalesforceId(sfdcAccountId)) return false;
	const res = await sfdcQuery<{ Id: string }>(
		`SELECT Id FROM Opportunity WHERE AccountId = ${soqlString(sfdcAccountId)} AND ${CONTRACT_TYPE_FIELD} = 'Subscription' AND IsClosed = false LIMIT 1`
	);
	return res.records.length > 0;
}
