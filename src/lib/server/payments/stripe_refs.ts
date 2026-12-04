/**
 * Copies the Stripe identifiers of a subscription to Salesforce, so the two can be compared:
 *
 *   ServiceContract  Stripe_Subscription_Id__c, Stripe_Customer_Id__c          — which subscription
 *   Payment__c       one per billing period: Stripe_Invoice_Id__c (the match key), Stripe_Payment_Intent_Id__c,
 *                    Stripe_Charge_Id__c, Stripe_Receipt_Email__c, Payment_Method__c, Stripe_Payment_Method_Type__c
 *
 * Fields are listed in docs/custom-subscription.md. They are written separately from the payment itself: an org
 * missing one of them keeps collecting payments, and the gap is logged.
 */
import type Stripe from 'stripe';
import { sql } from '../db';
import { getStripe } from '../stripe';
import { sfdcQuery, sobjectUpdate, SalesforceApiError } from '../salesforce/client';
import { soqlString } from '../salesforce/soql';
import { logError } from '../error_log';

/** Salesforce rejections that retrying cannot fix: a missing field or permission, or a value it will not take. */
const PERMANENT = new Set(['INVALID_FIELD', 'INVALID_FIELD_FOR_INSERT_UPDATE', 'DUPLICATE_VALUE', 'FIELD_INTEGRITY_EXCEPTION', 'STRING_TOO_LONG', 'INVALID_EMAIL_ADDRESS']);

export interface StripeRefs {
	subscriptionId: string | null;
	customerId: string | null;
	invoiceId: string | null;
	paymentIntentId: string | null;
	chargeId: string | null;
	paymentMethodId: string | null;
	paymentMethodType: string | null;
	receiptEmail: string | null;
}

const idOf = (v: string | { id?: string } | null | undefined): string | null => (typeof v === 'string' ? v : (v?.id ?? null));

/** Everything Stripe knows about one subscription invoice. Throws when Stripe cannot be read. */
export async function readInvoiceRefs(
	invoiceRef: string | { id?: string } | null | undefined,
	known: { subscriptionId?: string | null; customerId?: string | null; receiptEmail?: string | null } = {}
): Promise<StripeRefs> {
	const refs: StripeRefs = {
		subscriptionId: known.subscriptionId ?? null, customerId: known.customerId ?? null, invoiceId: idOf(invoiceRef),
		paymentIntentId: null, chargeId: null, paymentMethodId: null, paymentMethodType: null, receiptEmail: known.receiptEmail ?? null
	};
	if (!refs.invoiceId) return refs;
	const stripe = getStripe();
	// Webhook payloads leave out the invoice's payments, so the invoice is read again.
	const invoice = await stripe.invoices.retrieve(refs.invoiceId, { expand: ['payments'] });
	refs.customerId ??= idOf(invoice.customer);
	refs.receiptEmail ??= invoice.customer_email ?? null;
	const payment = invoice.payments?.data?.[0]?.payment;
	refs.paymentIntentId = payment?.type === 'payment_intent' ? idOf(payment.payment_intent) : null;
	if (!refs.paymentIntentId) return refs; // nothing was charged (for example a fully discounted invoice)
	const pi = await stripe.paymentIntents.retrieve(refs.paymentIntentId, { expand: ['latest_charge'] });
	const charge = pi.latest_charge && typeof pi.latest_charge !== 'string' ? (pi.latest_charge as Stripe.Charge) : null;
	refs.chargeId = charge?.id ?? idOf(pi.latest_charge);
	refs.paymentMethodId = idOf(pi.payment_method);
	refs.paymentMethodType = charge?.payment_method_details?.type ?? null;
	refs.receiptEmail = pi.receipt_email ?? charge?.billing_details?.email ?? refs.receiptEmail;
	return refs;
}

/** Write the non-empty values; empty ones never erase what Salesforce has. Throws only when a retry could help. */
async function write(object: 'ServiceContract' | 'Payment__c', id: string, values: Record<string, string | null>, accountId?: string) {
	const body = Object.fromEntries(Object.entries(values).filter(([, v]) => !!v));
	if (!Object.keys(body).length) return;
	try {
		await sobjectUpdate(object, id, body);
	} catch (e) {
		if (!(e instanceof SalesforceApiError) || !PERMANENT.has(e.errorCode ?? '')) throw e;
		await logError({
			source: 'stripe.sf_sync', operation: 'write_references', severity: 'warn', accountId, sfdcObject: object,
			errorCode: e.errorCode, errorMessage: e.message, context: { recordId: id, values: body }
		});
	}
}

export async function syncContractRefs(sfContractId: string, refs: StripeRefs, accountId?: string): Promise<void> {
	await write('ServiceContract', sfContractId, { Stripe_Subscription_Id__c: refs.subscriptionId, Stripe_Customer_Id__c: refs.customerId }, accountId);
}

export async function syncPaymentRefs(sfPaymentId: string, refs: StripeRefs, accountId?: string): Promise<void> {
	// Fields the app already used are written apart from the newer ones, so a missing new field cannot block them.
	await write('Payment__c', sfPaymentId, { Stripe_Payment_Intent_Id__c: refs.paymentIntentId, Payment_Method__c: refs.paymentMethodId }, accountId);
	await write('Payment__c', sfPaymentId, {
		Stripe_Invoice_Id__c: refs.invoiceId,
		Stripe_Charge_Id__c: refs.chargeId,
		Stripe_Receipt_Email__c: refs.receiptEmail,
		Stripe_Payment_Method_Type__c: refs.paymentMethodType
	}, accountId);
}

/**
 * The first payment of a new subscription (standard plan or custom), after the purchase has been stored.
 * Ignores every other Checkout Session. Safe to repeat.
 */
export async function syncCheckoutRefs(session: Stripe.Checkout.Session): Promise<void> {
	const kind = session.metadata?.kind;
	const subscriptionId = idOf(session.subscription);
	if ((kind !== 'subscription' && kind !== 'custom_subscription') || session.payment_status !== 'paid' || !subscriptionId) return;
	const [contract] = await sql<{ id: string; account_id: string; sfdc_service_contract_id: string | null; stripe_payment_intent_id: string }[]>`
		SELECT id, account_id, sfdc_service_contract_id, stripe_payment_intent_id
		FROM service_contracts WHERE stripe_subscription_id = ${subscriptionId} LIMIT 1`;
	// Not in Salesforce (yet): whoever is writing it calls this again once the contract is there.
	if (!contract?.sfdc_service_contract_id) return;

	const refs = await readInvoiceRefs(session.invoice, {
		subscriptionId, customerId: idOf(session.customer), receiptEmail: session.customer_details?.email ?? null
	});
	await syncContractRefs(contract.sfdc_service_contract_id, refs, contract.account_id);

	let paymentId = kind === 'custom_subscription' ? (session.metadata?.sfdc_payment_id ?? null) : null;
	if (kind === 'subscription') {
		// The checkout payment the app created with the contract.
		const found = await sfdcQuery<{ Id: string }>(
			`SELECT Id FROM Payment__c WHERE Service_Contract__c = ${soqlString(contract.sfdc_service_contract_id)}
			 AND (Order_Ref__c = ${soqlString(`${contract.id}:checkout`)} OR Stripe_Payment_Intent_Id__c = ${soqlString(contract.stripe_payment_intent_id)}) LIMIT 1`
		);
		paymentId = found.records[0]?.Id ?? null;
		if (!paymentId) {
			await logError({
				source: 'stripe.sf_sync', operation: 'find_checkout_payment', severity: 'warn', accountId: contract.account_id, sfdcObject: 'Payment__c',
				errorMessage: 'The subscription has no checkout payment record in Salesforce.', context: { sessionId: session.id, subscriptionId }
			});
		}
	}
	if (paymentId) await syncPaymentRefs(paymentId, refs, contract.account_id);
}
