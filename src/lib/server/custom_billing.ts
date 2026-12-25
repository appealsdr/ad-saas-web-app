/**
 * Monthly billing for a ServiceContract that Salesforce marks Contract_Type__c = 'Subscription'.
 *
 *  1. Its Payment__c records are listed like any other. Pay leads to /payments/subscribe/:paymentId.
 *  2. The client starts a Stripe subscription (Checkout, mode 'subscription'); the monthly amount is that
 *     payment's amount, read from Salesforce — never from the browser. The client first picks card or bank
 *     account; a card adds the processing fee as its own monthly line. The fee is never counted as revenue.
 *  3. On payment (return page and webhook, idempotent) that Payment__c is set to Paid and the contract becomes
 *     the account's plan.
 *  4. Each renewal sets the next unpaid Payment__c of the contract to Paid, or creates one when none is left.
 *  5. Stripe stops billing at the contract's EndDate.
 *
 * No extra database columns: a custom subscription is a `service_contracts` row of kind 'subscription' whose
 * payment key starts with CUSTOM_KEY_PREFIX.
 */
import type Stripe from 'stripe';
import { sql } from './db';
import { getStripe } from './stripe';
import { getOrCreateStripeCustomer } from './stripe_customer';
import { logError, describeError } from './error_log';
import { sfdcQuery, sobjectUpdate } from './salesforce/client';
import { createPayment } from './salesforce/payments';
import { isSubscriptionContract } from './salesforce/contract-type';
import { CONTRACT_TYPE_FIELD } from './salesforce/contracts';
import { isSalesforceId, soqlList, soqlString } from './salesforce/soql';
import { cancelServiceContract } from './salesforce';
import { activateAccountSubscription, type FulfillmentResult } from './checkout/fulfillment';
import { getOwnedPayment, BalanceError, STATUS_REQUEST, type OwnedPayment } from './payments/balance';
import { savePayment, markSalesforceStatus } from './payments/records';
import { readInvoiceRefs, syncContractRefs, syncPaymentRefs, type StripeRefs } from './payments/stripe_refs';
import { CUSTOM_KEY_PREFIX, isCustomSubscriptionKey } from './custom_billing_key';
import { subscriptionFee, subscriptionLineItems, feeCentsOf } from './payments/subscription_fee';
import type { SubscriptionMethod } from '../payments/fees';
import type { AccountCustomPlan } from '../custom-billing';

const SOURCE = 'custom_billing';
export const CUSTOM_KIND = 'custom_subscription';
/** Payment__c statuses that a renewal charge may settle. */
const UNPAID = [STATUS_REQUEST, 'Not Active', 'Pending', 'Failed'];
const DEAD_SUBSCRIPTION = new Set(['canceled', 'incomplete_expired']);

const cents = (n: number) => Math.round(n * 100);
const day = (d: Date) => d.toISOString().slice(0, 10);
/** Stripe stops billing at the end of the contract's last day. */
const endOfDay = (date: string) => Math.floor(new Date(`${date}T23:59:59Z`).getTime() / 1000);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface SfContract { Id: string; Name: string | null; StartDate: string | null; EndDate: string | null }
interface SfLine {
	Quantity: number | null; UnitPrice: number | null; Description: string | null;
	PricebookEntryId?: string | null; PricebookEntry?: { Product2?: { Name?: string | null } | null } | null;
}

async function readContract(sfContractId: string): Promise<SfContract | null> {
	const res = await sfdcQuery<SfContract>(
		`SELECT Id, Name, StartDate, EndDate FROM ServiceContract WHERE Id = ${soqlString(sfContractId)} LIMIT 1`
	);
	return res.records[0] ?? null;
}

async function readLines(sfContractId: string): Promise<{ name: string; description: string | null; quantity: number; unitPrice: number; pricebookEntryId: string | null }[]> {
	const res = await sfdcQuery<SfLine>(
		`SELECT Quantity, UnitPrice, Description, PricebookEntryId, PricebookEntry.Product2.Name FROM ContractLineItem WHERE ServiceContractId = ${soqlString(sfContractId)} ORDER BY CreatedDate ASC`
	);
	return res.records.map((l) => ({
		name: l.PricebookEntry?.Product2?.Name ?? 'Service', description: l.Description,
		quantity: Math.max(1, Math.round(Number(l.Quantity ?? 1))), unitPrice: Number(l.UnitPrice ?? 0),
		pricebookEntryId: l.PricebookEntryId ?? null
	}));
}

/** The account's active custom subscription, if any. */
async function activeCustomContract(accountId: string) {
	const [row] = await sql<{ id: string; sfdc_service_contract_id: string | null; stripe_subscription_id: string | null; stripe_payment_intent_id: string }[]>`
		SELECT sc.id, sc.sfdc_service_contract_id, sc.stripe_subscription_id, sc.stripe_payment_intent_id
		FROM accounts a JOIN service_contracts sc ON sc.id = a.active_subscription_contract_id
		WHERE a.id = ${accountId} AND sc.status = 'active'`;
	return row && isCustomSubscriptionKey(row.stripe_payment_intent_id) ? row : null;
}

// ─── Offer ────────────────────────────────────────────────────────────────

export type OfferStatus =
	| 'ready'          // the client can start the subscription
	| 'active'         // this contract is already subscribed
	| 'other_active'   // the account has another custom subscription
	| 'ended'          // the contract's end date has passed
	| 'paid'           // this payment is already paid
	| 'not_ready';     // Salesforce has not requested this payment

export interface SubscriptionOffer {
	status: OfferStatus;
	paymentId: string;
	paymentName: string;
	contractId: string;
	contractName: string;
	startDate: string | null;
	endDate: string | null;
	amount: number;
	currency: string;
	services: string[];
	/** A different plan that starting this subscription ends. */
	replacesPlan: string | null;
}

/** Null when the payment is not this account's or its contract is not a subscription contract. */
export async function getSubscriptionOffer(accountId: string, sfPaymentId: string): Promise<(SubscriptionOffer & { owned: OwnedPayment }) | null> {
	const owned = await getOwnedPayment(accountId, sfPaymentId);
	const sfContractId = owned?.payment.Service_Contract__c;
	if (!owned || !sfContractId || !(await isSubscriptionContract(sfContractId))) return null;
	const [contract, lines] = await Promise.all([readContract(sfContractId), readLines(sfContractId)]);
	if (!contract) return null;

	const [local] = await sql<{ status: string; stripe_subscription_id: string | null }[]>`
		SELECT status, stripe_subscription_id FROM service_contracts
		WHERE account_id = ${accountId} AND sfdc_service_contract_id = ${sfContractId}`;
	const other = await activeCustomContract(accountId);
	const [current] = await sql<{ product_name: string | null }[]>`
		SELECT (SELECT product_name FROM service_contract_line_items WHERE service_contract_id = sc.id ORDER BY created_at LIMIT 1) AS product_name
		FROM accounts a JOIN service_contracts sc ON sc.id = a.active_subscription_contract_id
		WHERE a.id = ${accountId} AND sc.kind = 'subscription' AND sc.status = 'active' AND sc.sfdc_service_contract_id IS DISTINCT FROM ${sfContractId}`;

	const p = owned.payment;
	const amount = Number(p.Amount__c ?? 0);
	const status: OfferStatus =
		local?.status === 'active' && local.stripe_subscription_id ? 'active'
		: p.Status__c === 'Paid' ? 'paid'
		: other && other.sfdc_service_contract_id !== sfContractId ? 'other_active'
		: contract.EndDate && contract.EndDate < day(new Date()) ? 'ended'
		: p.Status__c !== STATUS_REQUEST || cents(amount) < 50 ? 'not_ready'
		: 'ready';
	return {
		owned, status, paymentId: p.Id, paymentName: p.Name, contractId: sfContractId,
		contractName: contract.Name ?? 'Custom subscription', startDate: contract.StartDate, endDate: contract.EndDate,
		amount, currency: owned.currency.toUpperCase(),
		services: [...new Set(lines.map((l) => l.name))],
		replacesPlan: current ? (current.product_name ?? 'current plan') : null
	};
}

/**
 * Open (or reopen) the Stripe Checkout page for a contract's subscription. At most one open page and one live
 * subscription per contract, so a double click or a second tab cannot bill the client twice.
 */
export async function startCustomSubscription(
	accountId: string,
	user: { id: string; email: string; displayName?: string | null },
	sfPaymentId: string,
	origin: string,
	method: SubscriptionMethod = 'card'
): Promise<{ url: string }> {
	const offer = await getSubscriptionOffer(accountId, sfPaymentId);
	if (!offer) throw new BalanceError('Payment not found.', 404);
	if (offer.status === 'active') throw new BalanceError('You are already subscribed to this contract.', 409);
	if (offer.status === 'paid') throw new BalanceError('This payment has already been paid.', 409);
	if (offer.status === 'other_active') throw new BalanceError('Your account already has a custom subscription. Contact us to change it.', 409);
	if (offer.status !== 'ready') throw new BalanceError('This subscription is not ready to start yet.', 409);

	const customer = await getOrCreateStripeCustomer(accountId, { email: user.email, name: user.displayName ?? user.email }, { userId: user.id });
	if (!customer.ok) throw new BalanceError('Could not set up billing. Please try again.', 502);
	const stripe = getStripe();

	const subs = await stripe.subscriptions.list({ customer: customer.customerId, status: 'all', limit: 100 });
	if (subs.data.some((s) => s.metadata?.sfdc_contract_id === offer.contractId && !DEAD_SUBSCRIPTION.has(s.status))) {
		throw new BalanceError('A subscription for this contract already exists. It can take a minute to appear.', 409);
	}

	const amountCents = cents(offer.amount);
	const currency = offer.currency.toLowerCase();
	const fee = subscriptionFee(amountCents, method);
	const sessions = await stripe.checkout.sessions.list({ customer: customer.customerId, limit: 100 });
	const mine = sessions.data.filter((s) => s.metadata?.kind === CUSTOM_KIND && s.metadata.sfdc_contract_id === offer.contractId);
	for (const s of mine.filter((s) => s.status === 'open')) {
		if (s.url && s.metadata!.sfdc_payment_id === offer.paymentId && s.metadata!.fee_method === method && s.amount_total === fee.totalCents) return { url: s.url };
		await stripe.checkout.sessions.expire(s.id);
	}

	const metadata = {
		kind: CUSTOM_KIND, account_id: accountId, user_id: user.id,
		sfdc_contract_id: offer.contractId, sfdc_payment_id: offer.paymentId, amount_cents: String(amountCents), fee_cents: String(fee.feeCents), fee_method: method
	};
	const session = await stripe.checkout.sessions.create(
		{
			mode: 'subscription',
			customer: customer.customerId,
			payment_method_types: [method],
			line_items: subscriptionLineItems({ currency, interval: 'month', name: offer.contractName, baseCents: amountCents, fee }),
			success_url: `${origin}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
			cancel_url: `${origin}/payments/subscribe/${encodeURIComponent(offer.paymentId)}`,
			metadata,
			subscription_data: { metadata }
		},
		// Two simultaneous clicks share the key, so Stripe returns one page. A newer key follows each earlier page.
		{ idempotencyKey: `custom-sub-${offer.contractId}-${mine[0]?.id ?? 'first'}-${method}` }
	);
	if (!session.url) throw new BalanceError('Could not start the subscription.', 502);
	return { url: session.url };
}

// ─── Fulfilment ───────────────────────────────────────────────────────────

interface Charge { reference: string; paymentIntentId: string | null }

/** The payment record's Stripe reference: the PaymentIntent, or the invoice id when nothing was charged. */
const chargeOf = (refs: StripeRefs, fallback: string): Charge => ({ reference: refs.paymentIntentId ?? refs.invoiceId ?? fallback, paymentIntentId: refs.paymentIntentId });

async function recordInApp(charge: Charge, kind: 'subscription' | 'renewal', accountId: string, sfPaymentId: string | null, subscriptionId: string, contractId: string, feeCents: number) {
	if (!charge.paymentIntentId) return;
	try {
		const pi = await getStripe().paymentIntents.retrieve(charge.paymentIntentId);
		await savePayment(pi, { kind, accountId, sfPaymentId, subscriptionId, feeCents });
		await sql`UPDATE stripe_payments SET service_contract_id = ${contractId} WHERE stripe_payment_intent_id = ${pi.id}`;
		await markSalesforceStatus(pi.id, 'applied');
	} catch (e) {
		await logError({ source: SOURCE, operation: 'record_payment', severity: 'warn', accountId, errorMessage: message(e), context: { paymentIntentId: charge.paymentIntentId } });
	}
}

async function markPaymentPaid(sfPaymentId: string, paid: { amountCents: number; at: Date; reference: string; sessionId?: string }) {
	await sobjectUpdate('Payment__c', sfPaymentId, {
		Status__c: 'Paid',
		PaidAt__c: paid.at.toISOString(),
		Payment_Date__c: day(paid.at),
		Total_Paid__c: paid.amountCents / 100,
		Stripe_Payment_Intent_Id__c: paid.reference,
		...(paid.sessionId ? { Stripe_Checkout_Session_Id__c: paid.sessionId } : {})
	});
}

/** End the plan this subscription replaces, in Stripe too so the client stops paying for it. */
async function replacePreviousPlan(accountId: string, contractId: string, paidAt: Date): Promise<boolean> {
	const [prev] = await sql<{ id: string; sfdc_service_contract_id: string | null; stripe_subscription_id: string | null; paid_at: Date }[]>`
		SELECT sc.id, sc.sfdc_service_contract_id, sc.stripe_subscription_id, sc.paid_at
		FROM accounts a JOIN service_contracts sc ON sc.id = a.active_subscription_contract_id
		WHERE a.id = ${accountId} AND sc.status = 'active' AND sc.id <> ${contractId}`;
	if (!prev) return true;
	if (prev.paid_at.getTime() > paidAt.getTime()) {
		await logError({ source: SOURCE, operation: 'superseded_subscription', severity: 'warn', accountId, errorMessage: 'A newer plan is already active; check both subscriptions in Stripe.', context: { activeContractId: prev.id, contractId } });
		return false;
	}
	if (prev.stripe_subscription_id) {
		try {
			await getStripe().subscriptions.cancel(prev.stripe_subscription_id);
		} catch (e) {
			// Already gone is fine; anything else must be retried, or the client is billed for two plans.
			const code = (e as { code?: string }).code;
			if (code !== 'resource_missing' && !/canceled subscription/i.test(message(e))) throw e;
		}
	}
	await sql`UPDATE service_contracts SET status = 'cancelled', payment_status = 'Canceled' WHERE id = ${prev.id}`;
	if (prev.sfdc_service_contract_id) await cancelServiceContract(prev.sfdc_service_contract_id, { accountId });
	return true;
}

/**
 * Apply a paid custom-subscription Checkout Session. Null when the session is something else. Safe to repeat;
 * `retry: true` asks the webhook to deliver again.
 */
export async function persistCustomSubscription(session: Stripe.Checkout.Session, opts: { paidAt?: Date } = {}): Promise<FulfillmentResult | null> {
	const meta = session.metadata ?? {};
	if (meta.kind !== CUSTOM_KIND || session.payment_status !== 'paid') return null;
	const subscriptionId = typeof session.subscription === 'string' ? session.subscription : (session.subscription?.id ?? null);
	if (!subscriptionId) return null;
	const { account_id: accountId, user_id: userId, sfdc_contract_id: sfContractId, sfdc_payment_id: sfPaymentId } = meta;
	let localId = '';
	const fail = async (error: string, retry: boolean): Promise<FulfillmentResult> => {
		await logError({ source: SOURCE, operation: 'activate', userId: userId || null, accountId, errorMessage: error, context: { sessionId: session.id, subscriptionId, sfContractId, sfPaymentId } });
		if (localId) await sql`UPDATE service_contracts SET sync_status = 'failed', sync_error = ${error.slice(0, 1000)} WHERE id = ${localId}`;
		return { localContractId: localId || null, syncStatus: 'failed', syncError: error, retry };
	};

	try {
		if (!accountId || !isSalesforceId(sfContractId) || !isSalesforceId(sfPaymentId)) return await fail('Checkout Session is missing subscription metadata.', false);
		const [account] = await sql<{ sfdc_account_id: string | null }[]>`SELECT sfdc_account_id FROM accounts WHERE id = ${accountId}`;
		if (!account) return await fail('The account on the Checkout Session does not exist.', false);
		const contract = await readContract(sfContractId);
		if (!contract) return await fail('The Salesforce contract no longer exists.', false);

		const paidAt = opts.paidAt ?? new Date();
		// The price; the pass-through card fee is not revenue.
		const feeCents = feeCentsOf(meta);
		const amountCents = session.amount_total != null ? session.amount_total - feeCents : Number(meta.amount_cents);
		const key = `${CUSTOM_KEY_PREFIX}${session.id}`;
		const startDate = contract.StartDate ?? day(paidAt);
		const fallbackEnd = new Date(paidAt);
		fallbackEnd.setUTCFullYear(fallbackEnd.getUTCFullYear() + 1);
		const endDate = contract.EndDate ?? day(fallbackEnd);
		const months = Math.max(1, Math.round((Date.parse(endDate) - Date.parse(startDate)) / (30.44 * 864e5)));
		const lines = await readLines(sfContractId);

		const stored = await sql.begin(async (tx) => {
			// The return page and the webhook arrive together: store the contract one at a time.
			await tx`SELECT pg_advisory_xact_lock(hashtext(${sfContractId}))`;
			const [existing] = await tx<{ id: string; status: string; stripe_subscription_id: string | null }[]>`
				SELECT id, status, stripe_subscription_id FROM service_contracts WHERE sfdc_service_contract_id = ${sfContractId}`;
			if (existing?.stripe_subscription_id === subscriptionId) return { id: existing.id, ended: existing.status !== 'active' };
			if (existing?.status === 'active' && existing.stripe_subscription_id) return { id: existing.id, conflict: true };
			const [row] = await tx<{ id: string }[]>`
				INSERT INTO service_contracts (
					account_id, user_id, stripe_payment_intent_id, stripe_subscription_id, stripe_receipt_email,
					amount_cents, currency, paid_at, start_date, end_date, term_months, kind, status, payment_status,
					sfdc_service_contract_id, sfdc_account_id, sync_status
				) VALUES (
					${accountId}, (SELECT id FROM users WHERE id::text = ${userId ?? ''}), ${key}, ${subscriptionId},
					${session.customer_details?.email ?? null}, ${amountCents}, ${(session.currency || 'usd').toUpperCase()}, ${paidAt},
					${startDate}, ${endDate}, ${months}, 'subscription', 'active', 'Subscription',
					${sfContractId}, ${account.sfdc_account_id}, 'pending'
				)
				ON CONFLICT (sfdc_service_contract_id) DO UPDATE SET
					stripe_payment_intent_id = EXCLUDED.stripe_payment_intent_id, stripe_subscription_id = EXCLUDED.stripe_subscription_id,
					amount_cents = EXCLUDED.amount_cents, paid_at = EXCLUDED.paid_at, start_date = EXCLUDED.start_date,
					end_date = EXCLUDED.end_date, term_months = EXCLUDED.term_months, kind = 'subscription', status = 'active',
					payment_status = 'Subscription', cancel_requested_at = NULL, sync_status = 'pending'
				WHERE service_contracts.account_id = EXCLUDED.account_id
				RETURNING id`;
			if (!row) return null;
			await tx`DELETE FROM service_contract_line_items WHERE service_contract_id = ${row.id}`;
			for (const l of lines.length ? lines : [{ name: contract.Name ?? 'Custom subscription', description: null, quantity: 1, unitPrice: amountCents / 100, pricebookEntryId: null }]) {
				await tx`
					INSERT INTO service_contract_line_items (service_contract_id, product_name, product_description, sfdc_pricebook_entry_id, unit_price, quantity, currency)
					VALUES (${row.id}, ${l.name}, ${l.description}, ${l.pricebookEntryId}, ${l.unitPrice}, ${l.quantity}, ${(session.currency || 'usd').toUpperCase()})`;
			}
			return { id: row.id };
		});
		if (!stored) return await fail('The contract is stored under another account.', false);
		if ('conflict' in stored) return await fail('This contract already has a different live subscription; check Stripe for a double charge.', false);
		localId = stored.id;
		// A late redelivery for a subscription that has since ended must not bring it back.
		if ('ended' in stored && stored.ended) return { localContractId: localId, syncStatus: 'synced' };

		const active = await replacePreviousPlan(accountId, localId, paidAt);
		if (active) await sql`UPDATE accounts SET active_subscription_contract_id = ${localId} WHERE id = ${accountId}`;
		if (contract.EndDate && endOfDay(contract.EndDate) > Date.now() / 1000) {
			await getStripe().subscriptions.update(subscriptionId, { cancel_at: endOfDay(contract.EndDate), proration_behavior: 'none' });
		}

		const charge = chargeOf(await readInvoiceRefs(session.invoice), key);
		const current = (await sfdcQuery<{ Status__c: string | null; Stripe_Payment_Intent_Id__c: string | null }>(
			`SELECT Status__c, Stripe_Payment_Intent_Id__c FROM Payment__c WHERE Id = ${soqlString(sfPaymentId)} LIMIT 1`
		)).records[0];
		if (!current) return await fail('The first payment record no longer exists in Salesforce.', false);
		if (current.Status__c !== 'Paid') {
			await markPaymentPaid(sfPaymentId, { amountCents, at: paidAt, reference: charge.reference, sessionId: session.id });
		} else if (current.Stripe_Payment_Intent_Id__c !== charge.reference) {
			return await fail('The first payment was already paid another way; check Stripe for a double charge.', false);
		}
		await recordInApp(charge, 'subscription', accountId, sfPaymentId, subscriptionId, localId, feeCents);
		await sql`UPDATE service_contracts SET sync_status = 'synced', sync_error = NULL, synced_at = now() WHERE id = ${localId}`;

		// Best-effort Salesforce bookkeeping: failures are logged and do not undo the payment.
		try {
			await sobjectUpdate('ServiceContract', sfContractId, { Payment_Status__c: 'Subscription' });
		} catch (e) {
			await logError({ source: SOURCE, operation: 'set_payment_status', severity: 'warn', accountId, sfdcObject: 'ServiceContract', errorMessage: message(e) });
		}
		if (active) await activateAccountSubscription(accountId, userId || null, localId, sfContractId);
		return { localContractId: localId, syncStatus: 'synced' };
	} catch (e) {
		return await fail(describeError(e).errorMessage, true);
	}
}

/**
 * invoice.payment_succeeded for a renewal. False when the subscription is not a custom one. Throws on failure so
 * Stripe delivers the event again.
 */
export async function applyCustomRenewal(invoice: Stripe.Invoice, stripeEventId: string): Promise<boolean> {
	const details = invoice.parent?.subscription_details;
	const ref = details?.subscription;
	const subscriptionId = typeof ref === 'string' ? ref : (ref?.id ?? null);
	if (!subscriptionId) return false;
	const [contract] = await sql<{ id: string; account_id: string; sfdc_service_contract_id: string; stripe_payment_intent_id: string }[]>`
		SELECT id, account_id, sfdc_service_contract_id, stripe_payment_intent_id
		FROM service_contracts WHERE stripe_subscription_id = ${subscriptionId} LIMIT 1`;
	if (!contract) {
		if (details?.metadata?.kind !== CUSTOM_KIND) return false;
		throw new Error(`Renewal for ${subscriptionId} arrived before its contract was stored.`);
	}
	if (!isCustomSubscriptionKey(contract.stripe_payment_intent_id)) return false;

	const refs = await readInvoiceRefs(invoice, { subscriptionId, customerId: typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer?.id ?? null) });
	const charge = chargeOf(refs, invoice.id!);
	const sfContractId = contract.sfdc_service_contract_id;
	const feeCents = feeCentsOf(details?.metadata);
	const paidCents = Math.max(0, invoice.amount_paid - feeCents);
	const paidAt = invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000) : new Date();
	const done = await sfdcQuery<{ Id: string }>(
		`SELECT Id FROM Payment__c WHERE Service_Contract__c = ${soqlString(sfContractId)} AND Stripe_Payment_Intent_Id__c = ${soqlString(charge.reference)} LIMIT 1`
	);
	let sfPaymentId: string | null = done.records[0]?.Id ?? null;
	if (!sfPaymentId) {
		const open = await sfdcQuery<{ Id: string; Amount__c: number | null }>(
			`SELECT Id, Amount__c FROM Payment__c WHERE Service_Contract__c = ${soqlString(sfContractId)} AND Status__c IN (${soqlList(UNPAID)}) ORDER BY Payment_Date__c ASC NULLS LAST, CreatedDate ASC`
		);
		sfPaymentId = open.records.find((p) => cents(Number(p.Amount__c ?? 0)) === paidCents)?.Id ?? null;
		if (sfPaymentId) {
			await markPaymentPaid(sfPaymentId, { amountCents: paidCents, at: paidAt, reference: charge.reference });
		} else {
			// The org's payment flow needs a Case; reuse the one on the contract's earlier payments.
			const earlier = await sfdcQuery<{ Case__c: string | null }>(
				`SELECT Case__c FROM Payment__c WHERE Service_Contract__c = ${soqlString(sfContractId)} AND Case__c != null ORDER BY CreatedDate DESC LIMIT 1`
			);
			const created = await createPayment(
				{
					amount: paidCents / 100, currency: (invoice.currency || 'usd').toUpperCase(),
					description: 'Subscription renewal', paymentType: 'Subscription Renewal', status: 'Paid', paidAt,
					stripe: { paymentIntentId: charge.reference, eventId: stripeEventId },
					sfdcServiceContractId: sfContractId, sfdcCaseId: earlier.records[0]?.Case__c ?? null
				},
				{ accountId: contract.account_id }
			);
			if (!created.ok) throw new Error(`Failed to create renewal Payment__c: ${created.error}`);
			sfPaymentId = created.id;
		}
	}
	await syncContractRefs(sfContractId, refs, contract.account_id);
	await syncPaymentRefs(sfPaymentId!, refs, contract.account_id);
	await recordInApp(charge, 'renewal', contract.account_id, sfPaymentId, subscriptionId, contract.id, feeCents);
	return true;
}

// ─── Account page ─────────────────────────────────────────────────────────

/** The earliest requested payment on a subscription contract of this account that has never been subscribed. */
async function findOffer(accountId: string): Promise<AccountCustomPlan['offer']> {
	const [account] = await sql<{ sfdc_account_id: string | null }[]>`SELECT sfdc_account_id FROM accounts WHERE id = ${accountId}`;
	if (!account?.sfdc_account_id || !isSalesforceId(account.sfdc_account_id)) return null;
	const contracts = await sfdcQuery<SfContract>(
		`SELECT Id, Name, StartDate, EndDate FROM ServiceContract WHERE AccountId = ${soqlString(account.sfdc_account_id)} AND ${CONTRACT_TYPE_FIELD} = 'Subscription' ORDER BY CreatedDate DESC LIMIT 50`
	);
	const subscribed = await sql<{ sfdc_service_contract_id: string }[]>`
		SELECT sfdc_service_contract_id FROM service_contracts
		WHERE account_id = ${accountId} AND stripe_subscription_id IS NOT NULL AND sfdc_service_contract_id IS NOT NULL`;
	const taken = new Set(subscribed.map((r) => r.sfdc_service_contract_id));
	const today = day(new Date());
	const open = contracts.records.filter((c) => !taken.has(c.Id) && (!c.EndDate || c.EndDate >= today));
	if (!open.length) return null;
	const payments = await sfdcQuery<{ Id: string; Amount__c: number | null; Service_Contract__c: string }>(
		`SELECT Id, Amount__c, Service_Contract__c FROM Payment__c WHERE Service_Contract__c IN (${soqlList(open.map((c) => c.Id))}) AND Status__c = ${soqlString(STATUS_REQUEST)} ORDER BY Payment_Date__c ASC NULLS LAST, CreatedDate ASC`
	);
	const p = payments.records.find((x) => cents(Number(x.Amount__c ?? 0)) >= 50);
	if (!p) return null;
	const c = open.find((x) => x.Id === p.Service_Contract__c)!;
	const lines = await readLines(c.Id);
	return {
		paymentId: p.Id, contractName: c.Name ?? 'Custom subscription', amount: Number(p.Amount__c), currency: 'USD',
		startDate: c.StartDate, endDate: c.EndDate, services: [...new Set(lines.map((l) => l.name))]
	};
}

/** Never throws: the account page still renders, without the custom plan details, when a source is down. */
export async function loadAccountCustomPlan(accountId: string): Promise<AccountCustomPlan> {
	const result: AccountCustomPlan = { offer: null, active: null, endedOn: null };
	const report = (operation: string) => (e: unknown) =>
		logError({ source: SOURCE, operation, severity: 'warn', accountId, errorMessage: message(e) });
	try {
		const active = await activeCustomContract(accountId);
		if (active) {
			result.active = { paymentFailed: false, nextCharge: null };
			if (active.stripe_subscription_id) {
				try {
					const sub = await getStripe().subscriptions.retrieve(active.stripe_subscription_id);
					const next = sub.items.data[0]?.current_period_end;
					result.active = {
						paymentFailed: sub.status === 'past_due' || sub.status === 'unpaid',
						nextCharge: next && (!sub.cancel_at || next < sub.cancel_at) ? day(new Date(next * 1000)) : null
					};
				} catch (e) {
					await report('read_subscription')(e);
				}
			}
			return result;
		}
		const [ended] = await sql<{ end_date: Date }[]>`
			SELECT end_date FROM service_contracts
			WHERE account_id = ${accountId} AND status = 'cancelled' AND stripe_payment_intent_id LIKE ${CUSTOM_KEY_PREFIX + '%'}
			ORDER BY end_date DESC LIMIT 1`;
		result.endedOn = ended ? day(ended.end_date) : null;
		result.offer = await findOffer(accountId);
	} catch (e) {
		await report('load_account_plan')(e);
	}
	return result;
}

/** A reason the account may not buy a standard plan right now, or null. */
export async function standardPlanBlock(accountId: string): Promise<string | null> {
	const plan = await loadAccountCustomPlan(accountId);
	if (plan.active) return 'Your account is on a custom subscription. Contact us to change it.';
	if (plan.offer) return 'Your custom subscription is ready. Start it from your account page, or contact us to choose a standard plan.';
	return null;
}
