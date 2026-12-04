/**
 * ServiceContract.Contract_Type__c decides how a contract's payments are collected:
 * 'Subscription' → a monthly Stripe subscription; anything else → one-time payments.
 */
import { sfdcQuery, SalesforceApiError } from './client';
import { CONTRACT_TYPE_FIELD } from './contracts';
import { isSalesforceId, soqlList, soqlString } from './soql';
import { logError } from '../error_log';

/**
 * Throws when Salesforce cannot be asked: guessing could charge a subscription contract once as a one-time
 * payment. An org without the field (or without read access to it) has no subscription contracts here.
 */
export async function isSubscriptionContract(sfContractId: string): Promise<boolean> {
	if (!isSalesforceId(sfContractId)) return false;
	try {
		const res = await sfdcQuery<Record<string, unknown>>(
			`SELECT ${CONTRACT_TYPE_FIELD} FROM ServiceContract WHERE Id = ${soqlString(sfContractId)} LIMIT 1`
		);
		return res.records[0]?.[CONTRACT_TYPE_FIELD] === 'Subscription';
	} catch (e) {
		if (e instanceof SalesforceApiError && e.errorCode === 'INVALID_FIELD') {
			await logError({
				source: 'custom_billing', operation: 'read_contract_type', severity: 'warn', sfdcObject: 'ServiceContract',
				errorCode: e.errorCode, errorMessage: e.message, context: { sfdcServiceContractId: sfContractId }
			});
			return false;
		}
		throw e;
	}
}

/** Which of these contracts are subscription contracts, for labelling lists. Throws when Salesforce cannot be asked. */
export async function listSubscriptionContractIds(sfContractIds: string[]): Promise<Set<string>> {
	const out = new Set<string>();
	const valid = sfContractIds.filter(isSalesforceId);
	for (let i = 0; i < valid.length; i += 150) {
		const res = await sfdcQuery<{ Id: string }>(
			`SELECT Id FROM ServiceContract WHERE Id IN (${soqlList(valid.slice(i, i + 150))}) AND ${CONTRACT_TYPE_FIELD} = 'Subscription'`,
			{ paginate: true }
		);
		for (const r of res.records) out.add(r.Id);
	}
	return out;
}
