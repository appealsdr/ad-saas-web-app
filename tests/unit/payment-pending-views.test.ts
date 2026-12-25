/** Server-rendered checks of what a client sees while a payment is not finished. */
import { describe, it, expect, vi } from 'vitest';
import { render } from 'svelte/server';

// The page header (notifications, breadcrumbs) is not what is tested here.
vi.mock('$components/layout/Topbar.svelte', () => ({ default: () => {} }));

import PayPage from '../../src/routes/(app)/payments/pay/[paymentId]/+page.svelte';
import SuccessPage from '../../src/routes/checkout/success/+page.svelte';
import SubscribePage from '../../src/routes/(app)/payments/subscribe/[paymentId]/+page.svelte';

const text = (c: unknown, data: Record<string, unknown>) =>
	render(c as never, { props: { data } } as never).body.replace(/<!--.*?-->|<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('Pay page', () => {
	const pay = (over: Record<string, unknown>) =>
		text(PayPage, { paymentId: 'a1B', contractId: 'c', name: 'PN-1', description: 'Balance', amount: 300, fee: 9.27, currency: 'USD', paid: false, payable: true, isDepositBalance: false, pending: null, lastFailure: null, ...over });

	it.each([
		[{ kind: 'processing', startedAt: '2026-11-20T12:00:00Z' }, "Please don't pay again."],
		[{ kind: 'verification', url: 'https://payments.stripe.com/verify/x' }, 'Verify your bank account to finish this payment.'],
		[{ kind: 'received' }, 'We have received your payment.']
	])('shows %o instead of a payment form', (pending, message) => {
		const out = pay({ pending });
		expect(out).toContain(message);
		expect(out).not.toContain('Loading secure payment form');
		expect(out).not.toContain('card processing fee');
	});
	it('offers the form when nothing is pending', () => expect(pay({})).toContain('Loading secure payment form'));
});

describe('checkout result page', () => {
	const result = (paymentStatus: string, verification: unknown = null) =>
		text(SuccessPage, { paymentStatus, verification, amountTotal: 30000, currency: 'usd', customerEmail: null, productName: null, contractInfo: null });

	it.each([
		['succeeded', 'Payment received'],
		['paid', 'Payment received'],
		['processing', 'several business days'],
		['unpaid', 'Payment processing'],
		['requires_payment_method', 'You have not been charged.'],
		['canceled', 'Payment did not go through']
	])('%s', (status, message) => expect(result(status)).toContain(message));
	it('links to bank verification', () => {
		const out = render(SuccessPage as never, { props: { data: { paymentStatus: 'requires_action', verification: { url: 'https://payments.stripe.com/verify/x' } } } } as never).body;
		expect(out).toContain('href="https://payments.stripe.com/verify/x"');
		expect(out).toContain('Verify your bank account');
	});
});

describe('subscribe page', () => {
	const offer = { status: 'ready', paymentId: 'a0U', paymentName: 'PN-1', contractId: '810', contractName: 'Ads', startDate: null, endDate: null, amount: 880, currency: 'USD', services: [], replacesPlan: null };
	const subscribe = (over: Record<string, unknown> = {}) => text(SubscribePage, { offer, cardFee: 26.6, inFlight: null, lastFailure: null, ...over });

	it('shows the card fee in the monthly total, with a fee-free bank option', () => {
		const out = subscribe();
		expect(out).toContain('$26.60 processing fee');
		expect(out).toContain('US bank account (no fee)');
		expect(out).toContain('Subscribe · $906.60/month');
	});
	it('offers no second payment while a bank payment is processing', () => {
		const out = subscribe({ inFlight: { kind: 'processing', startedAt: '2026-12-25T16:33:49Z' } });
		expect(out).toContain("Please don't pay again.");
		expect(out).not.toContain('Subscribe ·');
	});
});
