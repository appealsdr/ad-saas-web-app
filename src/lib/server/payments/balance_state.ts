/**
 * Where a balance payment stands in Stripe. A bank debit stays `processing` for days while Salesforce still says
 * 'Request Payment', so Stripe is asked before another payment is started for the same record.
 */
import type Stripe from 'stripe';
import { getStripe } from '../stripe';

/** Longer than any payment method takes to settle or to be verified. */
const LOOKBACK_DAYS = 90;

export type PendingPayment =
	/** Charged successfully; Salesforce has not caught up yet. */
	| { kind: 'received' }
	| { kind: 'processing'; startedAt: string }
	/** Bank account waiting for micro-deposit verification. */
	| { kind: 'verification'; url: string | null };

export const PENDING_MESSAGE: Record<PendingPayment['kind'], string> = {
	received: 'We have already received a payment for this balance. It will show as Paid shortly.',
	processing: 'A payment for this balance is already processing. Bank payments can take several business days.',
	verification: 'A bank payment for this balance is waiting for your bank account to be verified.'
};

/** Every recent PaymentIntent of a customer, newest first. Lists (not searches): search results lag behind. */
export async function listCustomerIntents(customerId: string): Promise<Stripe.PaymentIntent[]> {
	const gte = Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 86_400;
	const found: Stripe.PaymentIntent[] = [];
	let after: string | undefined;
	for (;;) {
		const page = await getStripe().paymentIntents.list({
			customer: customerId, created: { gte }, limit: 100, expand: ['data.latest_charge'],
			...(after ? { starting_after: after } : {})
		});
		found.push(...page.data);
		after = page.data.at(-1)?.id;
		if (!page.has_more || !after) return found;
	}
}

/** The PaymentIntents of one Payment__c, newest first. */
export async function listBalanceIntents(customerId: string, paymentId: string): Promise<Stripe.PaymentIntent[]> {
	return (await listCustomerIntents(customerId)).filter((i) => i.metadata?.kind === 'balance' && i.metadata.payment_id === paymentId);
}

/** Where to send the client to verify their bank account, when that is what the payment is waiting for. */
export function verificationOf(pi: Stripe.PaymentIntent): { url: string | null } | null {
	if (pi.status !== 'requires_action' || pi.next_action?.type !== 'verify_with_microdeposits') return null;
	return { url: pi.next_action.verify_with_microdeposits?.hosted_verification_url ?? null };
}

const refunded = (pi: Stripe.PaymentIntent) => typeof pi.latest_charge === 'object' && !!pi.latest_charge?.refunded;

/** The payment that rules out starting another one, or null when the balance is open to be paid. */
export function pendingPayment(intents: Stripe.PaymentIntent[]): PendingPayment | null {
	if (intents.some((i) => i.status === 'succeeded' && !refunded(i))) return { kind: 'received' };
	const processing = intents.find((i) => i.status === 'processing' || i.status === 'requires_capture');
	if (processing) return { kind: 'processing', startedAt: new Date(processing.created * 1000).toISOString() };
	for (const i of intents) {
		const verification = verificationOf(i);
		if (verification) return { kind: 'verification', ...verification };
	}
	return null;
}

/** Intents that have not charged anything and can still be completed or cancelled. */
export const isUnfinished = (pi: Stripe.PaymentIntent) =>
	pi.status === 'requires_payment_method' || pi.status === 'requires_confirmation' || pi.status === 'requires_action';

/** Why the latest attempt did not go through, in Stripe's words for the payer. */
export function lastFailure(intents: Stripe.PaymentIntent[]): string | null {
	const latest = intents.find((i) => i.status !== 'canceled');
	return latest?.status === 'requires_payment_method' ? (latest.last_payment_error?.message ?? null) : null;
}
