/**
 * The one place values are turned into SOQL text. Every value interpolated into
 * a query goes through soqlString() / soqlList() — never hand-quote it.
 *
 * SOQL escapes with a backslash. SQL-style quote doubling ('') does NOT work,
 * and the backslash itself must be escaped too, otherwise an input ending in
 * `\` swallows the escape of the character after it and closes the literal.
 *
 * Escaping keeps a value inside its literal. Where a value must be a record Id,
 * also check isSalesforceId() and skip the query when it fails.
 */

const ESCAPES: Record<string, string> = {
	'\\': '\\\\',
	"'": "\\'",
	'"': '\\"',
	'\n': '\\n',
	'\r': '\\r',
	'\t': '\\t',
	'\b': '\\b',
	'\f': '\\f'
};

/** Escape the inside of a SOQL string literal (does not add the quotes). */
export function escapeSoql(value: string): string {
	// A single pass, so a backslash added by one escape is never escaped again.
	return value.replace(/[\\'"\n\r\t\b\f]/g, (c) => ESCAPES[c]);
}

/** A complete, quoted SOQL string literal. */
export function soqlString(value: string): string {
	return `'${escapeSoql(value)}'`;
}

/** Comma-separated literals for `IN (…)`. Callers skip the query when empty. */
export function soqlList(values: readonly string[]): string {
	return values.map(soqlString).join(',');
}

const SALESFORCE_ID_RE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/;

/** 15- or 18-character alphanumeric Salesforce record Id. */
export function isSalesforceId(value: unknown): value is string {
	return typeof value === 'string' && SALESFORCE_ID_RE.test(value);
}

// ─── Account scope ──────────────────────────────────────────────────────
//
// Anything the app lists "for the whole account" (cases, messages, required
// files, payments, contracts) should filter by the Account → Store__c
// relationship, never by an `IN ('id','id', …)` list of record Ids. The REST
// query endpoint takes the SOQL in the URL, so a long Id list fails with
// `414 URI Too Long` for accounts with many stores/cases. These helpers keep
// the query the same size however big the account is.
//
// The Salesforce account Id must come from the server (accounts.sfdc_account_id
// for the signed-in user's account), never from request input.

/** Max Ids per `IN (…)` list when an explicit Id list cannot be avoided. */
export const SOQL_IN_CHUNK = 150;

/** Split `values` into groups of at most `size` (default SOQL_IN_CHUNK). */
export function chunk<T>(values: readonly T[], size: number = SOQL_IN_CHUNK): T[][] {
	const n = Math.max(1, Math.floor(size));
	const out: T[][] = [];
	for (let i = 0; i < values.length; i += n) out.push(values.slice(i, i + n));
	return out;
}

function requireAccountId(sfdcAccountId: string): string {
	if (!isSalesforceId(sfdcAccountId)) throw new Error('Invalid Salesforce account Id');
	return soqlString(sfdcAccountId);
}

/** `(SELECT Id FROM Store__c WHERE Account__c = '<account>')` — the account's stores. */
export function accountStoresSubquery(sfdcAccountId: string): string {
	return `(SELECT Id FROM Store__c WHERE Account__c = ${requireAccountId(sfdcAccountId)})`;
}

/**
 * `<storeField> IN (<account's stores>)` for an object with its own Store__c
 * lookup (Case, Required_File__c, …). `storeField` is a fixed field name, never user input.
 */
export function inAccountStores(storeField: string, sfdcAccountId: string): string {
	return `${storeField} IN ${accountStoresSubquery(sfdcAccountId)}`;
}

/**
 * `<storeRelationship>.Account__c = '<account>'` for an object reached through a
 * parent, e.g. `storeInAccount('Case__r.Store__r', acc)` for Case_Message__c rows.
 * Used where the store is two hops away, as a plain relationship filter that
 * avoids semi-join restrictions on cross-object fields. `storeRelationship` is a
 * fixed path, never user input.
 */
export function storeInAccount(storeRelationship: string, sfdcAccountId: string): string {
	return `${storeRelationship}.Account__c = ${requireAccountId(sfdcAccountId)}`;
}
