/**
 * Stripe processing fee pass-through.
 *
 * Stripe charges us a fee on every card payment; we pass it on to the client for CARD payments only (AD-1952).
 * All other payment methods carry no fee — the company absorbs that cost (see $lib/payments/fees).
 * The fee is GROSSED UP so that after Stripe takes its cut we still net the base price:
 *   total = (base + fixed) / (1 - percent)      fee = total - base
 *
 * Configure with STRIPE_FEE_PERCENT (default 2.9) and STRIPE_FEE_FIXED_CENTS (default 30);
 * set STRIPE_FEE_PERCENT=0 and STRIPE_FEE_FIXED_CENTS=0 to turn the surcharge off.
 * Pure + env-driven so server load functions and PaymentIntent creation always agree.
 */
import { env } from '$env/dynamic/private';
import { computeFee, type FeeBreakdown } from '$lib/payments/fees';

function num(v: string | undefined, fallback: number): number {
	const n = v === undefined || v === '' ? NaN : Number(v);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Card fee in cents on top of `baseCents`: the same figure the charge uses, so a page never shows another. */
export function stripeFeeCents(baseCents: number): number {
	return feeForMethod(baseCents, 'card').feeCents;
}

/**
 * Fee for the payment method the client selected. Only card carries a fee (env-configured rate above, so
 * STRIPE_FEE_PERCENT=0 still switches the surcharge off); every other method is fee-free.
 */
export function feeForMethod(baseCents: number, method: string | null | undefined): FeeBreakdown {
	const pct = num(env.STRIPE_FEE_PERCENT, 2.9) / 100;
	const fixedCents = num(env.STRIPE_FEE_FIXED_CENTS, 30);
	return computeFee(baseCents, method, { pct, fixedCents });
}

/** Fee in currency units (dollars), rounded to cents. */
export function stripeFee(base: number): number {
	return stripeFeeCents(Math.round(base * 100)) / 100;
}
