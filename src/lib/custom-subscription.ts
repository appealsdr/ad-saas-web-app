/** Custom subscription pricing request — shared by the form and the server. */
export const CUSTOM_TERMS = [3, 6, 12, 24, 36] as const;
export const MAX_NEEDS_LENGTH = 2000;
export const MAX_CASES_PER_MONTH = 10000;

/**
 * available — the client can send a request.
 * requested — an Opportunity is open; sales is negotiating it in Salesforce.
 * agreed    — the Opportunity was won and its contract has not ended.
 * unlinked  — the account or the user is not in Salesforce yet, so no Opportunity can be created.
 */
export type CustomSubscriptionState =
	| { status: 'available' | 'unlinked' }
	| { status: 'requested' | 'agreed'; requestedAt: string | null };
