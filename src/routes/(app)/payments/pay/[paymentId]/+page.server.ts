import { error, redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { logError, describeError } from '$lib/server/error_log';
import { sql } from '$lib/server/db';
import { stripeFee } from '$lib/server/payments/fees';
import { getOwnedPayment, STATUS_REQUEST } from '$lib/server/payments/balance';
import { isSubscriptionContract } from '$lib/server/salesforce/contract-type';
import { syncStripePayments } from '$lib/server/payments/reconcile';
import { lastFailure, listBalanceIntents, pendingPayment, type PendingPayment } from '$lib/server/payments/balance_state';

/** What Stripe already holds for this record. Informational: the intent endpoint enforces it. */
async function stripeProgress(accountId: string, paymentId: string, userId: string) {
	const none = { pending: null as PendingPayment | null, lastFailure: null as string | null };
	try {
		const [a] = await sql<{ stripe_customer_id: string | null }[]>`SELECT stripe_customer_id FROM accounts WHERE id = ${accountId}`;
		if (!a?.stripe_customer_id) return none;
		const intents = await listBalanceIntents(a.stripe_customer_id, paymentId);
		const pending = pendingPayment(intents);
		return { pending, lastFailure: pending ? null : lastFailure(intents) };
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'payments.pay_page', operation: 'read_progress', severity: 'warn', userId, accountId, errorMessage: d.errorMessage, context: { paymentId } });
		return none;
	}
}

export const load: PageServerLoad = async ({ params, locals }) => {
	if (!locals.user) throw redirect(303, '/login');
	const [u] = await sql<{ account_id: string | null }[]>`SELECT account_id FROM users WHERE id = ${locals.user.id} LIMIT 1`;
	if (!u?.account_id) throw error(403, 'No account.');
	let owned;
	let subscription = false;
	// Records a payment that settled since the last visit, before Salesforce is read.
	await syncStripePayments(u.account_id);
	try {
		owned = await getOwnedPayment(u.account_id, params.paymentId);
		const contract = owned?.payment.Service_Contract__c;
		if (contract && owned!.payment.Status__c !== 'Paid') subscription = await isSubscriptionContract(contract);
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'payments.pay_page', operation: 'get_owned_payment', userId: locals.user.id, accountId: u.account_id, errorMessage: d.errorMessage, stack: d.stack, context: { paymentId: params.paymentId } });
		throw error(502, 'Could not load this payment right now. Please try again.');
	}
	if (!owned) throw error(404, 'Payment not found.');
	// Every Pay button leads here; a subscription contract is paid by subscribing instead.
	if (subscription) throw redirect(303, `/payments/subscribe/${encodeURIComponent(owned.payment.Id)}`);
	const p = owned.payment;
	const progress = p.Status__c === STATUS_REQUEST
		? await stripeProgress(u.account_id, p.Id, locals.user.id)
		: { pending: null, lastFailure: null };
	return {
		...progress,
		contractId: owned.contractId,
		paymentId: p.Id,
		name: p.Name,
		description: p.Description__c ?? 'Service balance',
		amount: p.Amount__c ?? 0,
		fee: stripeFee(p.Amount__c ?? 0),
		currency: owned.currency.toUpperCase(),
		status: p.Status__c ?? 'Pending',
		// Informational only — /api/payments/:id/intent re-checks Salesforce before any charge.
		payable: p.Status__c === STATUS_REQUEST,
		paid: p.Status__c === 'Paid',
		// The remaining part of a deposit service (its deposit was paid when ordering).
		isDepositBalance: p.Payment_Type__c === 'Balance' && !!p.Contract_Line_Item__c
	};
};
