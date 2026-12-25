/**
 * Brings the app up to date with Stripe for one account, and says which payments are still on their way.
 *
 * A bank debit settles after the client has left the checkout page. The webhook is what normally records it, but
 * pages that offer a payment must not depend on it having arrived: they call `syncStripePayments` first, which
 *   - stores every succeeded payment the app has not recorded yet (never a new charge; all writes are idempotent),
 *   - reports the ones still processing or waiting for bank verification, so no second payment is offered,
 *   - ends a subscription whose first bank payment failed, so the client can try again.
 *
 * It never throws: when Stripe cannot be read the page renders from Salesforce alone, and the payment endpoints
 * still refuse duplicates on their own.
 */
import type Stripe from 'stripe';
import { sql } from '../db';
import { getStripe } from '../stripe';
import { logError, describeError } from '../error_log';
import { applyBalancePaid, ensurePaymentStored } from './balance';
import { listCustomerIntents, pendingPayment, lastFailure } from './balance_state';
import { syncCheckoutRefs } from './stripe_refs';
import { fulfillPaymentIntent, isCheckoutPaymentIntent, persistSubscriptionContract } from '../checkout/fulfillment';
import { CUSTOM_KIND, persistCustomSubscription } from '../custom_billing';
import { endFailedSubscription, firstPaymentOf } from './subscription_state';

/** A first checkout payment older than this is not stored automatically; staff import it from the admin console. */
const ORDER_LOOKBACK_DAYS = 30;

export type InFlight =
	| { kind: 'processing'; startedAt: string }
	| { kind: 'verification'; url: string | null };

export interface StripeSync {
	/** By Salesforce Payment__c id. */
	payments: Map<string, InFlight>;
	/** Custom subscriptions, by Salesforce ServiceContract id. */
	contracts: Map<string, InFlight>;
	/** A standard plan purchase. */
	plan: InFlight | null;
	/** New orders: no contract or Salesforce payment exists until the money arrives. */
	orders: (InFlight & { amountCents: number; currency: string })[];
	/** Why the latest attempt did not go through, by Payment__c id. */
	failures: Map<string, string>;
}

const empty = (): StripeSync => ({ payments: new Map(), contracts: new Map(), plan: null, orders: [], failures: new Map() });

const running = new Map<string, Promise<StripeSync>>();

export function syncStripePayments(accountId: string): Promise<StripeSync> {
	// Several pages (and tabs) load at once: one pass serves them all.
	let pass = running.get(accountId);
	if (!pass) {
		pass = run(accountId).finally(() => running.delete(accountId));
		running.set(accountId, pass);
	}
	return pass;
}

async function run(accountId: string): Promise<StripeSync> {
	const out = empty();
	const report = async (operation: string, e: unknown, context: Record<string, unknown> = {}) => {
		const d = describeError(e);
		await logError({ source: 'payments.reconcile', operation, severity: 'warn', accountId, errorMessage: d.errorMessage, stack: d.stack, context });
	};
	try {
		const [account] = await sql<{ stripe_customer_id: string | null }[]>`SELECT stripe_customer_id FROM accounts WHERE id = ${accountId}`;
		const customerId = account?.stripe_customer_id;
		if (!customerId) return out;
		await Promise.all([
			syncSubscriptions(accountId, customerId, out, report).catch((e) => report('subscriptions', e)),
			syncIntents(accountId, customerId, out, report).catch((e) => report('payment_intents', e))
		]);
	} catch (e) {
		await report('sync', e);
	}
	return out;
}

type Report = (operation: string, e: unknown, context?: Record<string, unknown>) => Promise<void>;

async function syncSubscriptions(accountId: string, customerId: string, out: StripeSync, report: Report) {
	const sessions = await getStripe().checkout.sessions.list({ customer: customerId, limit: 100, expand: ['data.subscription', 'data.invoice'] });
	const mine = sessions.data.filter(
		(s) => s.status === 'complete' && s.mode === 'subscription' && s.metadata?.account_id === accountId &&
			(s.metadata.kind === CUSTOM_KIND || s.metadata.kind === 'subscription')
	);
	if (!mine.length) return;
	const subscriptionOf = (s: Stripe.Checkout.Session) => (typeof s.subscription === 'string' ? null : s.subscription);
	const ids = mine.map((s) => subscriptionOf(s)?.id).filter((x): x is string => !!x);
	const stored = await sql<{ stripe_subscription_id: string; sync_status: string }[]>`
		SELECT stripe_subscription_id, sync_status FROM service_contracts WHERE stripe_subscription_id = ANY(${ids})`;
	const local = new Map(stored.map((r) => [r.stripe_subscription_id, r.sync_status]));

	for (const session of mine) {
		const subscription = subscriptionOf(session);
		if (!subscription || subscription.status === 'canceled' || subscription.status === 'incomplete_expired') continue;
		const meta = session.metadata!;
		const custom = meta.kind === CUSTOM_KIND;
		try {
			if (session.payment_status === 'paid') {
				// A standard plan's Salesforce records are never written twice, so any stored row is final.
				const status = local.get(subscription.id);
				if (custom ? status === 'synced' : status !== undefined) continue;
				const invoice = typeof session.invoice === 'string' ? null : session.invoice;
				const paid = invoice?.status_transitions?.paid_at;
				const opts = { paidAt: new Date((paid ?? session.created) * 1000) };
				if (custom) await persistCustomSubscription(session, opts);
				else await persistSubscriptionContract(session, opts);
				await syncCheckoutRefs(session);
				continue;
			}
			if (session.payment_status !== 'unpaid') continue;
			const first = await firstPaymentOf(session);
			if (first.state === 'failed') {
				await endFailedSubscription(session, first.reason);
				if (meta.sfdc_payment_id) out.failures.set(meta.sfdc_payment_id, first.reason);
				continue;
			}
			const inFlight: InFlight = first.state === 'verification'
				? { kind: 'verification', url: first.url }
				: { kind: 'processing', startedAt: new Date(session.created * 1000).toISOString() };
			if (!custom) out.plan = inFlight;
			if (meta.sfdc_payment_id) out.payments.set(meta.sfdc_payment_id, inFlight);
			if (meta.sfdc_contract_id) out.contracts.set(meta.sfdc_contract_id, inFlight);
		} catch (e) {
			await report('subscription', e, { sessionId: session.id });
		}
	}
}

const refunded = (pi: Stripe.PaymentIntent) => typeof pi.latest_charge === 'object' && !!pi.latest_charge?.refunded;

async function syncIntents(accountId: string, customerId: string, out: StripeSync, report: Report) {
	const intents = await listCustomerIntents(customerId);
	await syncBalances(accountId, intents.filter((i) => i.metadata?.kind === 'balance' && i.metadata.account_id === accountId), out, report);
	await syncOrders(intents.filter(isCheckoutPaymentIntent), out, report);
}

async function syncBalances(accountId: string, intents: Stripe.PaymentIntent[], out: StripeSync, report: Report) {
	const byPayment = new Map<string, Stripe.PaymentIntent[]>();
	for (const pi of intents) {
		const id = pi.metadata.payment_id;
		if (id) byPayment.set(id, [...(byPayment.get(id) ?? []), pi]);
	}
	const succeeded = intents.filter((i) => i.status === 'succeeded' && !refunded(i));
	// Already dealt with (including the ones staff have to look at): not applied or logged again.
	const done = new Set(
		succeeded.length
			? (await sql<{ id: string }[]>`
				SELECT stripe_payment_intent_id AS id FROM balance_payment_applications WHERE stripe_payment_intent_id = ANY(${succeeded.map((i) => i.id)})
				UNION SELECT stripe_payment_intent_id FROM stripe_payments WHERE stripe_payment_intent_id = ANY(${succeeded.map((i) => i.id)}) AND sf_status IN ('applied', 'already_paid', 'mismatch')`
			).map((r) => r.id)
			: []
	);
	for (const [paymentId, list] of byPayment) {
		try {
			for (const pi of list) {
				if (!succeeded.includes(pi) || done.has(pi.id)) continue;
				await applyBalancePaid(pi);
				await ensurePaymentStored(pi);
			}
		} catch (e) {
			await report('balance', e, { paymentId });
		}
		const pending = pendingPayment(list);
		if (!pending) {
			const failure = lastFailure(list);
			if (failure) out.failures.set(paymentId, failure);
		} else if (pending.kind === 'received') {
			// Collected but not (yet) Paid in Salesforce: never offered for payment again.
			out.payments.set(paymentId, { kind: 'processing', startedAt: new Date(list[0].created * 1000).toISOString() });
		} else {
			out.payments.set(paymentId, pending);
		}
	}
}

async function syncOrders(intents: Stripe.PaymentIntent[], out: StripeSync, report: Report) {
	for (const pi of intents) {
		if (pi.status !== 'processing') continue;
		out.orders.push({ kind: 'processing', startedAt: new Date(pi.created * 1000).toISOString(), amountCents: pi.amount, currency: pi.currency });
	}
	const gte = Date.now() / 1000 - ORDER_LOOKBACK_DAYS * 86_400;
	const paid = intents.filter((i) => i.status === 'succeeded' && !refunded(i) && i.created >= gte);
	if (!paid.length) return;
	const stored = await sql<{ id: string }[]>`
		SELECT stripe_payment_intent_id AS id FROM service_contracts WHERE stripe_payment_intent_id = ANY(${paid.map((i) => i.id)})`;
	const known = new Set(stored.map((r) => r.id));
	for (const pi of paid.filter((i) => !known.has(i.id))) {
		try {
			await fulfillPaymentIntent(pi);
		} catch (e) {
			await report('order', e, { paymentIntentId: pi.id });
		}
	}
}
