/**
 * POST /api/stripe/webhook
 *
 * Handles Stripe events that must be processed without the customer's browser
 * (purchases, Billing Portal cancellation, automatic subscription renewal charges):
 *
 *  - payment_intent.succeeded / checkout.session.completed /
 *    checkout.session.async_payment_succeeded — a checkout purchase was paid. Creates
 *    the local contract and its Salesforce records if /checkout/success has not
 *    (the customer may never get there). Idempotent with that page — see
 *    $lib/server/checkout/fulfillment. If nothing could be stored the delivery
 *    fails, so Stripe sends the event again.
 *
 *  - custom subscriptions (a Salesforce contract typed Subscription, see $lib/server/custom_billing):
 *    checkout.session.completed activates it and sets its first Payment__c to Paid; each renewal invoice
 *    settles the next unpaid Payment__c.
 *
 *  - checkout.session.async_payment_failed — the first bank payment of a subscription failed: the subscription is
 *    cancelled and its invoice voided.
 *
 *  - customer.subscription.updated — the customer cancels from Stripe's hosted
 *    Billing Portal (see /api/checkout/billing-portal) but keeps access until the
 *    paid period ends. The contract stays ACTIVE; its end date is set to the Stripe
 *    period end (and pushed to Salesforce) and the app shows "Ends <date>".
 *
 *  - payment_intent.succeeded — a customer paid a deposit balance through the Pay button; the existing
 *    Payment__c is marked Paid with the Stripe details (never a new record; repeated events are no-ops).
 *
 *  - payment_intent.payment_failed — a balance or checkout payment did not go through (a bank payment can fail
 *    days later). Recorded in the error log; a balance stays 'Request Payment', so it can be paid again.
 *
 *  - customer.subscription.deleted — the period ended (or immediate cancel). The
 *    contract is marked cancelled in the app and in Salesforce and the account no
 *    longer has an active subscription.
 *
 *  - invoice.payment_succeeded — Stripe auto-charges the customer every
 *    renewal term. The very first invoice for a subscription (billing_reason
 *    'subscription_create') is skipped here because that payment is already
 *    recorded when the initial contract is persisted; only
 *    later renewal invoices (billing_reason 'subscription_cycle') create a
 *    new Payment__c in Salesforce, linked to the existing ServiceContract.
 *
 * Configure in the Stripe dashboard: endpoint URL = <origin>/api/stripe/webhook,
 * events = checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed,
 * payment_intent.succeeded, payment_intent.payment_failed, customer.subscription.updated,
 * customer.subscription.deleted, invoice.payment_succeeded. Copy the
 * signing secret into STRIPE_WEBHOOK_SECRET.
 */
import { error, text } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getStripe } from '$lib/server/stripe';
import { createPayment } from '$lib/server/salesforce';
import { handleSubscriptionEnded, handleSubscriptionUpdated } from '$lib/server/subscription_lifecycle';
import { applyBalancePaid, ensurePaymentStored } from '$lib/server/payments/balance';
import { applyCustomRenewal, persistCustomSubscription } from '$lib/server/custom_billing';
import { readInvoiceRefs, syncCheckoutRefs, syncContractRefs, syncPaymentRefs } from '$lib/server/payments/stripe_refs';
import { sfdcQuery } from '$lib/server/salesforce/client';
import { soqlList, soqlString } from '$lib/server/salesforce/soql';
import { fulfillPaymentIntent, persistSubscriptionContract, type FulfillmentResult } from '$lib/server/checkout/fulfillment';
import { sql } from '$lib/server/db';
import { feeCentsOf } from '$lib/server/payments/subscription_fee';
import { endFailedSubscription, firstPaymentOf } from '$lib/server/payments/subscription_state';
import { logError, describeError } from '$lib/server/error_log';
import { env } from '$env/dynamic/private';

export const POST: RequestHandler = async ({ request }) => {
	const signature = request.headers.get('stripe-signature');
	const webhookSecret = env.STRIPE_WEBHOOK_SECRET;
	if (!webhookSecret) {
		await logError({
			source: 'stripe.webhook',
			operation: 'config',
			severity: 'error',
			errorMessage: 'STRIPE_WEBHOOK_SECRET is not set — cannot verify incoming webhooks.'
		});
		throw error(500, 'Webhook not configured.');
	}
	if (!signature) throw error(400, 'Missing stripe-signature header.');

	const rawBody = await request.text();
	let event: import('stripe').Stripe.Event;
	try {
		event = getStripe().webhooks.constructEvent(rawBody, signature, webhookSecret);
	} catch (e) {
		const desc = describeError(e);
		await logError({
			source: 'stripe.webhook',
			operation: 'verify_signature',
			severity: 'warn',
			errorMessage: desc.errorMessage
		});
		throw error(400, `Webhook signature verification failed: ${desc.errorMessage}`);
	}

	// Insert-first idempotency guard — Stripe redelivers events (retries,
	// manual resend from the dashboard). A conflict here means we've already
	// processed this exact event, so skip straight to acknowledging it.
	const isNewEvent = await claimWebhookEvent(event.id, event.type);
	if (!isNewEvent) return text('ok');

	try {
		await handleEvent(event);
	} catch (e) {
		// Release the claim: otherwise Stripe's retry is treated as a duplicate and the work is lost.
		await sql`DELETE FROM stripe_webhook_events WHERE stripe_event_id = ${event.id}`.catch(() => {});
		throw e;
	}

	return text('ok');
};

async function handleEvent(event: import('stripe').Stripe.Event): Promise<void> {
	if (event.type === 'customer.subscription.deleted') {
		const subscription = event.data.object as import('stripe').Stripe.Subscription;
		await handleSubscriptionEnded(subscription.id);
	}

	if (event.type === 'customer.subscription.updated') {
		await handleSubscriptionUpdated(event.data.object as import('stripe').Stripe.Subscription);
	}

	if (event.type === 'payment_intent.succeeded') {
		const pi = event.data.object as import('stripe').Stripe.PaymentIntent;
		// A deposit balance was paid: update the EXISTING Payment__c (idempotent with the return page), then make
		// sure the payment and its contract are stored in the app. Both ignore every other PaymentIntent.
		await applyBalancePaid(pi);
		await ensurePaymentStored(pi);
		// A checkout purchase was paid (ignores balance and subscription-invoice PaymentIntents).
		requireStored(await fulfillPaymentIntent(pi));
	}

	if (event.type === 'payment_intent.payment_failed') {
		await logPaymentFailure(event.data.object as import('stripe').Stripe.PaymentIntent);
	}

	if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
		const session = event.data.object as import('stripe').Stripe.Checkout.Session;
		const paidAt = new Date(event.created * 1000);
		requireStored(await persistSubscriptionContract(session, { paidAt }));
		// A Salesforce-agreed monthly subscription (ignores every other session).
		requireStored(await persistCustomSubscription(session, { paidAt }));
		// Stripe's identifiers on the Salesforce contract and its first payment (subscriptions only).
		await syncCheckoutRefs(session);
	}

	// A bank payment for a new subscription failed days after checkout: end it so the client can try again.
	if (event.type === 'checkout.session.async_payment_failed') {
		const session = event.data.object as import('stripe').Stripe.Checkout.Session;
		if (session.mode === 'subscription' && session.metadata?.account_id) {
			const first = await firstPaymentOf(session);
			await endFailedSubscription(session, first.state === 'failed' ? first.reason : 'The bank payment did not go through.');
		}
	}

	if (event.type === 'invoice.payment_succeeded') {
		const invoice = event.data.object as import('stripe').Stripe.Invoice;
		await handleInvoicePaymentSucceeded(invoice, event.id);
	}
}

/** Payments the app itself started; subscription invoices carry no `kind` and are Stripe's to retry. */
async function logPaymentFailure(pi: import('stripe').Stripe.PaymentIntent): Promise<void> {
	const kind = pi.metadata?.kind;
	if (!kind) return;
	const balance = kind === 'balance';
	// Only balance payments carry the app's own account id (checkout carries the Salesforce one).
	const accountId = pi.metadata.account_id;
	await logError({
		source: balance ? 'payments.balance' : 'stripe.payment_intent',
		operation: 'payment_failed',
		severity: 'warn',
		accountId: balance && /^[0-9a-f-]{36}$/i.test(accountId ?? '') ? accountId : null,
		errorCode: pi.last_payment_error?.code,
		errorMessage: pi.last_payment_error?.message ?? 'The payment did not go through.',
		context: {
			paymentIntentId: pi.id, kind, paymentId: pi.metadata.payment_id,
			paymentMethodType: pi.last_payment_error?.payment_method?.type
		}
	});
}

/** Fail the delivery when a purchase could not be stored but may be on a retry. */
function requireStored(result: FulfillmentResult | null): void {
	if (result?.retry) throw error(500, 'Purchase not stored yet.');
}

/** Returns true the first time this event id is seen, false on a redelivery. */
async function claimWebhookEvent(eventId: string, eventType: string): Promise<boolean> {
	const inserted = await sql<{ stripe_event_id: string }[]>`
		INSERT INTO stripe_webhook_events (stripe_event_id, event_type)
		VALUES (${eventId}, ${eventType})
		ON CONFLICT (stripe_event_id) DO NOTHING
		RETURNING stripe_event_id
	`;
	return inserted.length > 0;
}

async function handleInvoicePaymentSucceeded(
	invoice: import('stripe').Stripe.Invoice,
	stripeEventId: string
): Promise<void> {
	// The first invoice on a new subscription is already recorded as a
	// Payment__c when the initial contract is persisted
	// (see createServiceContractWithLines -> createPayment). Only later
	// renewal charges need a webhook-driven Payment__c.
	if (invoice.billing_reason !== 'subscription_cycle') return;

	// A custom subscription settles the contract's existing monthly payments instead of always adding one.
	if (await applyCustomRenewal(invoice, stripeEventId)) return;

	// Stripe's newer Invoice shape nests the subscription under
	// parent.subscription_details rather than a top-level `subscription` field.
	const subscriptionDetails = invoice.parent?.subscription_details;
	const subscriptionRef = subscriptionDetails?.subscription;
	const subscriptionId = typeof subscriptionRef === 'string' ? subscriptionRef : (subscriptionRef?.id ?? null);
	if (!subscriptionId) return;

	const [contract] = await sql<{
		id: string;
		account_id: string;
		sfdc_service_contract_id: string | null;
	}[]>`
		SELECT id, account_id, sfdc_service_contract_id
		FROM service_contracts
		WHERE stripe_subscription_id = ${subscriptionId}
		LIMIT 1
	`;
	if (!contract) {
		// No local record of this subscription (e.g. created outside this app).
		return;
	}
	if (!contract.sfdc_service_contract_id) {
		await logError({
			source: 'stripe.webhook',
			operation: 'invoice_payment_succeeded',
			severity: 'warn',
			accountId: contract.account_id,
			errorMessage: 'Renewal invoice paid but local contract has no Salesforce ServiceContract to link the payment to.',
			context: { subscriptionId, invoiceId: invoice.id, stripeEventId }
		});
		return;
	}

	const refs = await readInvoiceRefs(invoice, {
		subscriptionId,
		customerId: typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer?.id ?? null)
	});
	// Payment__c requires *some* Stripe reference: a $0 invoice (e.g. fully covered by a coupon) has no PaymentIntent.
	const reference = refs.paymentIntentId ?? invoice.id!;
	const sfContractId = contract.sfdc_service_contract_id;

	// A retried delivery must not add the same charge twice (earlier versions stored the invoice id).
	const existing = await sfdcQuery<{ Id: string }>(
		`SELECT Id FROM Payment__c WHERE Service_Contract__c = ${soqlString(sfContractId)} AND Stripe_Payment_Intent_Id__c IN (${soqlList([reference, invoice.id!])}) LIMIT 1`
	);
	let sfPaymentId = existing.records[0]?.Id;
	if (!sfPaymentId) {
		// The org's payment flow expects a Case: reuse the one on an earlier payment of this contract, if any.
		const earlier = await sfdcQuery<{ Case__c: string | null }>(
			`SELECT Case__c FROM Payment__c WHERE Service_Contract__c = ${soqlString(sfContractId)} AND Case__c != null ORDER BY CreatedDate DESC LIMIT 1`
		);
		const result = await createPayment(
			{
				amount: Math.max(0, invoice.amount_paid - feeCentsOf(subscriptionDetails?.metadata)) / 100,
				currency: (invoice.currency || 'usd').toUpperCase(),
				description: 'Subscription renewal',
				paymentType: 'Subscription Renewal',
				status: 'Paid',
				paidAt: invoice.status_transitions?.paid_at
					? new Date(invoice.status_transitions.paid_at * 1000)
					: new Date(),
				stripe: { paymentIntentId: reference, eventId: stripeEventId },
				sfdcServiceContractId: sfContractId,
				sfdcCaseId: earlier.records[0]?.Case__c ?? null
			},
			{ accountId: contract.account_id }
		);
		if (!result.ok) {
			await logError({
				source: 'stripe.webhook',
				operation: 'invoice_payment_succeeded',
				accountId: contract.account_id,
				errorMessage: `Failed to create renewal Payment__c: ${result.error}`,
				context: { subscriptionId, invoiceId: invoice.id, stripeEventId }
			});
			// Fail the delivery so Stripe sends it again.
			throw error(500, 'Renewal payment not stored yet.');
		}
		sfPaymentId = result.id;
	}
	await syncContractRefs(sfContractId, refs, contract.account_id);
	await syncPaymentRefs(sfPaymentId, refs, contract.account_id);
}
