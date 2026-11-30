/**
 * Account-level subscription lookup. One active plan covers every store in the
 * account; accounts.active_subscription_contract_id is the source of truth.
 */
import { sql } from './db';
import { isCustomSubscriptionKey } from './custom_billing_key';

export interface AccountSubscription {
	contractId: string;
	pricebookEntryId: string | null;
	planName: string | null;
	price: number | null;
	endDate: Date;
	stripeSubscriptionId: string | null;
	/** The customer cancelled: the plan stays active until endDate, then stops. */
	cancelling: boolean;
	/** A Salesforce-agreed subscription billed monthly: `price` is per month. Standard plans are per year. */
	custom: boolean;
}

export async function getAccountSubscription(accountId: string): Promise<AccountSubscription | null> {
	const [row] = await sql<
		{
			id: string;
			sfdc_pricebook_entry_id: string | null;
			product_name: string | null;
			unit_price: number | null;
			end_date: Date;
			stripe_subscription_id: string | null;
			cancelling: boolean;
			stripe_payment_intent_id: string;
			amount_cents: string;
		}[]
	>`
		SELECT sc.id, scli.sfdc_pricebook_entry_id, scli.product_name, scli.unit_price,
		       sc.end_date, sc.stripe_subscription_id, (sc.cancel_requested_at IS NOT NULL) AS cancelling,
		       sc.stripe_payment_intent_id, sc.amount_cents::text AS amount_cents
		FROM accounts a
		JOIN service_contracts sc ON sc.id = a.active_subscription_contract_id
		LEFT JOIN LATERAL (
			SELECT sfdc_pricebook_entry_id, product_name, unit_price
			FROM service_contract_line_items
			WHERE service_contract_id = sc.id ORDER BY created_at ASC LIMIT 1
		) scli ON TRUE
		WHERE a.id = ${accountId} AND sc.kind = 'subscription' AND sc.status = 'active'
	`;
	if (!row) return null;
	const custom = isCustomSubscriptionKey(row.stripe_payment_intent_id);
	return {
		custom,
		contractId: row.id,
		pricebookEntryId: row.sfdc_pricebook_entry_id,
		planName: custom ? 'Custom subscription' : row.product_name,
		price: custom ? Number(row.amount_cents) / 100 : row.unit_price === null ? null : Number(row.unit_price),
		endDate: row.end_date,
		stripeSubscriptionId: row.stripe_subscription_id,
		cancelling: row.cancelling
	};
}
