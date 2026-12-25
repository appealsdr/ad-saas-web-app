/** Custom (Salesforce-agreed, monthly) subscription — shapes shared by the pages and the server. */

export interface AccountCustomPlan {
	/** An agreed subscription contract waiting for the client to start it. */
	offer: { paymentId: string; contractName: string; amount: number; currency: string; startDate: string | null; endDate: string | null; services: string[]; processing?: boolean } | null;
	/** Only while a custom subscription is active. */
	active: { paymentFailed: boolean; nextCharge: string | null } | null;
	/** End date of the last custom subscription, when none is active. */
	endedOn: string | null;
}

export function formatMoney(amount: number, currency = 'USD'): string {
	try {
		return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
	} catch {
		return `${amount.toFixed(2)} ${currency}`;
	}
}

/** A date-only value shown as written, whatever the reader's time zone. */
export const formatDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
