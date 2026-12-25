/** The card processing fee on a subscription: its own recurring line, so every renewal carries it too. */
import { feeForMethod } from './fees';
import type { FeeBreakdown, SubscriptionMethod } from '../../payments/fees';

export const subscriptionFee = (baseCents: number, method: SubscriptionMethod): FeeBreakdown => feeForMethod(baseCents, method);

/** The fee recorded on a session or subscription; 0 for bank payments and for subscriptions started without one. */
export const feeCentsOf = (metadata: Record<string, string> | null | undefined): number => Number(metadata?.fee_cents) || 0;

export function subscriptionLineItems(o: {
	currency: string; interval: 'month' | 'year'; name: string; description?: string | null; baseCents: number; fee: FeeBreakdown;
}) {
	const line = (name: string, unitAmount: number, description?: string | null) => ({
		price_data: {
			currency: o.currency,
			unit_amount: unitAmount,
			recurring: { interval: o.interval },
			product_data: { name, ...(description ? { description } : {}) }
		},
		quantity: 1
	});
	return [line(o.name, o.baseCents, o.description), ...(o.fee.feeCents > 0 ? [line('Card processing fee', o.fee.feeCents)] : [])];
}
