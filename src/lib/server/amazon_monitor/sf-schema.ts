/**
 * Salesforce metadata the monitor writes to. NONE of these fields/objects
 * exist yet — they are the proposal in docs/spapi-investigation.md §4 and must
 * be created by a Salesforce admin before SPAPI_MONITOR_SYNC_SALESFORCE /
 * SPAPI_MONITOR_CREATE_CASES are turned on. Until then every write fails
 * closed (logged, retried next run, never blocks anything).
 */

/** Connection + health state mirrored onto Store__c (one set of fields per store). */
export const SF_STORE_FIELDS = {
	spapiStatus: 'SP_API_Status__c',                 // Picklist: Connected | Degraded | Lost | Not Connected | Unknown
	spapiConnectedAt: 'SP_API_Connected_At__c',      // DateTime — last successful Amazon consent
	spapiLastCheck: 'SP_API_Last_Check__c',          // DateTime
	spapiLastHealthy: 'SP_API_Last_Healthy__c',      // DateTime
	spapiLastError: 'SP_API_Last_Error__c',          // Text(255), redacted
	spapiRenewalDue: 'SP_API_Authorization_Renewal__c', // Date
	spnStatus: 'SPN_Status__c',                      // Picklist: Active | Partial | Missing | Disabled | Unknown
	spnSubscriptions: 'SPN_Subscriptions__c',        // Long Text — "ACCOUNT_STATUS_CHANGED: active; …"
	spnLastNotification: 'SPN_Last_Notification__c', // DateTime
	accountHealthStatus: 'Amazon_Account_Status__c', // Picklist: Normal | At Risk | Deactivated
	accountHealthRating: 'Amazon_AHR__c',            // Number(4,0)
	lastScan: 'Amazon_Monitor_Last_Scan__c'          // DateTime
} as const;

/** History of connection changes — a Flow on insert alerts the account team. */
export const SF_CONNECTION_EVENT = {
	object: 'Amazon_Connection_Event__c',
	externalId: 'External_Id__c',  // Text(36), External ID + Unique — our spapi_connection_events.id
	store: 'Store__c',             // Lookup(Store__c)
	account: 'Account__c',         // Lookup(Account)
	channel: 'Channel__c',         // Picklist: SP-API | SPN
	event: 'Event__c',             // Picklist: Connected | Lost | Degraded | Restored | Expiring | Subscription Missing | Subscription Restored
	previousStatus: 'Previous_Status__c',
	newStatus: 'New_Status__c',
	detail: 'Detail__c',           // Long Text
	occurredAt: 'Occurred_At__c'   // DateTime
} as const;

/** Extra fields on Case for monitor-created cases. */
export const SF_CASE_FIELDS = {
	findingId: 'Amazon_Finding_Id__c',   // Text(36), External ID + Unique — idempotency key (our finding id)
	issueType: 'Amazon_Issue_Type__c',   // Text / Picklist — catalog label, e.g. "ODR (Order Defect Rate)"
	evidence: 'Amazon_Evidence__c',      // Long Text (131072) — structured JSON evidence
	detectedAt: 'Amazon_Detected_At__c', // DateTime
	expediteBy: 'Amazon_Expedite_By__c', // DateTime — 48h appeal deadline when relevant
	store: 'Store__c'                    // existing lookup
} as const;

export const SF_EVIDENCE_MAX = 131_072;
export const SF_DESCRIPTION_MAX = 32_000;
export const SF_COMMENT_MAX = 4_000;
