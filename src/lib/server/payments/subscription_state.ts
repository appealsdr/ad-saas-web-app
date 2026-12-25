/**
 * Where the first payment of a completed subscription checkout stands. With a bank debit the Checkout Session is
 * `complete` but `unpaid` until the money arrives, or never does.
 */
import type Stripe from 'stripe';
import { getStripe } from '../stripe';
import { logError } from '../error_log';
import { verificationOf } from './balance_state';

export type FirstPayment =
	| { state: 'processing' }
	| { state: 'verification'; url: string | null }
	| { state: 'failed'; reason: string };

const idOf = (v: string | { id?: string } | null | undefined): string | null => (typeof v === 'string' ? v : (v?.id ?? null));

export async function firstPaymentOf(session: Stripe.Checkout.Session): Promise<FirstPayment> {
	const invoiceId = idOf(session.invoice);
	if (!invoiceId) return { state: 'processing' };
	const stripe = getStripe();
	const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ['payments'] });
	const payment = invoice.payments?.data?.[0]?.payment;
	const piId = payment?.type === 'payment_intent' ? idOf(payment.payment_intent) : null;
	if (!piId) return { state: 'processing' };
	const pi = await stripe.paymentIntents.retrieve(piId);
	if (pi.status === 'requires_payment_method' || pi.status === 'canceled') {
		return { state: 'failed', reason: pi.last_payment_error?.message ?? 'The bank payment did not go through.' };
	}
	const verification = verificationOf(pi);
	return verification ? { state: 'verification', ...verification } : { state: 'processing' };
}

/** Stop the subscription whose first payment failed, so nothing is collected later and it can be started again. */
export async function endFailedSubscription(session: Stripe.Checkout.Session, reason: string): Promise<void> {
	const subscriptionId = idOf(session.subscription);
	if (!subscriptionId) return;
	const stripe = getStripe();
	const current = await stripe.subscriptions.retrieve(subscriptionId);
	if (current.status === 'canceled' || current.status === 'incomplete_expired') return;
	await stripe.subscriptions.cancel(subscriptionId);
	const invoiceId = idOf(session.invoice);
	// The unpaid first invoice must not stay collectible next to a new attempt.
	if (invoiceId) await stripe.invoices.voidInvoice(invoiceId).catch(() => {});
	await logError({
		source: 'payments.subscription', operation: 'first_payment_failed', severity: 'warn',
		accountId: session.metadata?.account_id ?? null, userId: session.metadata?.user_id ?? null,
		errorMessage: reason, context: { sessionId: session.id, subscriptionId }
	});
}
