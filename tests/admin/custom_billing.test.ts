import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown> & { Id: string };
const m = vi.hoisted(() => ({
	contracts: [] as Record<string, any>[],
	payments: [] as Record<string, any>[],
	updated: [] as { object: string; id: string; body: Record<string, unknown> }[],
	created: [] as Record<string, unknown>[],
	typeError: null as Error | null,
	failPaymentUpdate: false,
	sessions: [] as Record<string, any>[],
	subs: [] as Record<string, any>[],
	stripe: {} as Record<string, any>,
	cancelSf: vi.fn(), setAccount: vi.fn(), setStore: vi.fn()
}));

vi.mock('$lib/server/salesforce/client', async () => {
	const actual = await vi.importActual<typeof import('$lib/server/salesforce/client')>('$lib/server/salesforce/client');
	const ok = (records: unknown[]) => ({ records, done: true, totalSize: records.length });
	const quoted = (s: string, field: string) => new RegExp(`\\b${field} = '([^']*)'`).exec(s)?.[1];
	return {
		...actual,
		sfdcQuery: vi.fn(async (soql: string) => {
			if (/^SELECT Contract_Type__c FROM/.test(soql) && m.typeError) throw m.typeError;
			if (soql.includes('FROM ContractLineItem')) return ok([{ Quantity: 12, UnitPrice: 500, Description: null, PricebookEntryId: '01uADS', PricebookEntry: { Product2: { Name: 'Advertising' } } }]);
			if (soql.includes('FROM ServiceContract')) {
				const id = quoted(soql, 'Id');
				const account = quoted(soql, 'AccountId');
				return ok(m.contracts.filter((c) => (!id || c.Id === id) && (!account || c.AccountId === account) && (!/Contract_Type__c = 'Subscription'/.test(soql) || c.Contract_Type__c === 'Subscription')));
			}
			if (soql.includes('FROM Payment__c')) {
				const id = quoted(soql, 'Id');
				const contract = quoted(soql, 'Service_Contract__c');
				const ref = quoted(soql, 'Stripe_Payment_Intent_Id__c');
				const statuses = /Status__c IN \(([^)]*)\)/.exec(soql)?.[1];
				const status = quoted(soql, 'Status__c');
				return ok(m.payments.filter((p) => (!id || p.Id === id) && (!contract || p.Service_Contract__c === contract) && (!ref || p.Stripe_Payment_Intent_Id__c === ref)
					&& (!statuses || statuses.includes(`'${p.Status__c}'`)) && (!status || p.Status__c === status)
					&& (!/Service_Contract__c IN/.test(soql) || soql.includes(`'${p.Service_Contract__c}'`)) && (!/Case__c != null/.test(soql) || p.Case__c)));
			}
			return ok([]);
		}),
		sobjectUpdate: vi.fn(async (object: string, id: string, body: Record<string, unknown>) => {
			if (object === 'Payment__c' && m.failPaymentUpdate) throw new Error('UNABLE_TO_LOCK_ROW');
			m.updated.push({ object, id, body });
			Object.assign(m.payments.find((p) => p.Id === id) ?? {}, body);
		}),
		sobjectCreate: vi.fn(async (_o: string, body: Record<string, unknown>) => {
			m.created.push(body);
			return { success: true, id: 'a0UNEW00000000001', errors: [] };
		})
	};
});
vi.mock('$lib/server/salesforce', async () => {
	const actual = await vi.importActual<object>('$lib/server/salesforce');
	return { ...actual, cancelServiceContract: m.cancelSf, setAccountActiveServiceContract: m.setAccount, setStoreActiveServiceContract: m.setStore, getWhiteGloveStoreRecordTypeId: async () => null };
});
vi.mock('$lib/server/stripe', () => ({ getStripe: () => m.stripe }));
vi.mock('$lib/server/stripe_customer', () => ({ getOrCreateStripeCustomer: async () => ({ ok: true, customerId: 'cus_1' }) }));

import { sql } from '$lib/server/db';
import { hasDb, makeAccount, makeUser, uniq } from '../setup/db';
import { SalesforceApiError } from '$lib/server/salesforce/client';
import { isSubscriptionContract } from '$lib/server/salesforce/contract-type';
import { createBalanceIntent, type OwnedPayment } from '$lib/server/payments/balance';
import { getAccountSubscription } from '$lib/server/subscription';
import { handleSubscriptionEnded, handleSubscriptionUpdated } from '$lib/server/subscription_lifecycle';
import { load as loadPaymentsPage } from '../../src/routes/(app)/payments/+page.server';
import { syncStripePayments } from '$lib/server/payments/reconcile';
import { applyCustomRenewal, getSubscriptionOffer, loadAccountCustomPlan, persistCustomSubscription, standardPlanBlock, startCustomSubscription } from '$lib/server/custom_billing';

const d = describe.skipIf(!hasDb);
const sfId = (prefix: string) => (prefix + uniq().toUpperCase().replace(/-/g, '')).padEnd(18, 'A').slice(0, 18);
const END = '2099-12-31';

beforeEach(() => {
	Object.assign(m, { contracts: [], payments: [], updated: [], created: [], typeError: null, failPaymentUpdate: false, sessions: [], subs: [] });
	for (const f of [m.cancelSf, m.setAccount, m.setStore]) f.mockReset();
	m.stripe = {
		paymentIntents: {
			create: vi.fn(async () => ({ id: 'pi_once', client_secret: 'secret' })),
			list: vi.fn(async () => ({ data: [], has_more: false })),
			retrieve: vi.fn(async (id: string) => ({ id, status: 'succeeded', amount: 88000, currency: 'usd', metadata: {}, created: 1_900_000_000, latest_charge: null, payment_method: 'pm_1' }))
		},
		subscriptions: {
			list: vi.fn(async () => ({ data: m.subs })),
			update: vi.fn(async () => ({})),
			cancel: vi.fn(async () => ({})),
			retrieve: vi.fn(async () => ({ status: 'active', cancel_at: null, items: { data: [{ current_period_end: 1_900_000_000 }] } }))
		},
		checkout: { sessions: {
			list: vi.fn(async () => ({ data: m.sessions })),
			create: vi.fn(async () => ({ id: 'cs_new', url: 'https://stripe.test/cs_new' })),
			expire: vi.fn(async () => ({}))
		} },
		invoices: { retrieve: vi.fn(async () => ({ payments: { data: [{ payment: { type: 'payment_intent', payment_intent: 'pi_first_' + invoiceSeq } }] } })) }
	};
});
let invoiceSeq = '';

async function setup(type = 'Subscription') {
	invoiceSeq = uniq();
	const sfAccount = sfId('001');
	const account = await makeAccount({ sfdc: sfAccount });
	const user = await makeUser({ accountId: account.id, role: 'owner' });
	const contractId = sfId('810');
	m.contracts.push({ Id: contractId, AccountId: sfAccount, Name: 'Advertisement', StartDate: '2026-01-01', EndDate: END, Contract_Type__c: type, CreatedDate: '2026-01-01T00:00:00.000+0000' });
	const payment = (n: number, status: string): Row => {
		const p = { Id: sfId('a0U'), Name: `PN-${n}`, Amount__c: 880, Status__c: status, Payment_Type__c: 'Recurring', Description__c: `Month ${n}`, Service_Contract__c: contractId, Contract_Line_Item__c: null, Stripe_Payment_Intent_Id__c: null, Case__c: '500CASE000000001', CreatedDate: '2026-01-01T00:00:00.000+0000' };
		m.payments.push(p);
		return p;
	};
	return { account, user, sfAccount, contractId, first: payment(1, 'Request Payment'), second: payment(2, 'Not Active'), buyer: { id: user.id, email: user.email } };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const session = (t: Setup, over: Record<string, unknown> = {}) => {
	const id = 'cs_' + uniq();
	return {
		id, payment_status: 'paid', status: 'complete', subscription: 'sub_' + id, invoice: 'in_' + id, amount_total: 88000, currency: 'usd', customer_details: { email: 'a@b.test' },
		metadata: { kind: 'custom_subscription', account_id: t.account.id, user_id: t.user.id, sfdc_contract_id: t.contractId, sfdc_payment_id: t.first.Id, amount_cents: '88000' },
		...over
	} as any;
};
const local = async (t: Setup) => (await sql<any[]>`SELECT * FROM service_contracts WHERE sfdc_service_contract_id = ${t.contractId}`)[0];
const invoice = (sub: string, amount = 88000) => ({ id: 'in_' + uniq(), amount_paid: amount, currency: 'usd', parent: { subscription_details: { subscription: sub, metadata: { kind: 'custom_subscription' } } }, status_transitions: { paid_at: 1_900_000_000 } }) as any;

describe('contract type', () => {
	it('treats an org without the field as one-time, but never guesses when Salesforce fails', async () => {
		m.typeError = new SalesforceApiError('No such column', 400, 'INVALID_FIELD');
		expect(await isSubscriptionContract('810AAAAAAAAAAAAAAA')).toBe(false);
		m.typeError = new SalesforceApiError('down', 503);
		await expect(isSubscriptionContract('810AAAAAAAAAAAAAAA')).rejects.toThrow('down');
	});
});

d('payments page', () => {
	const kinds = async (t: Setup) => {
		const data = (await loadPaymentsPage({ locals: { user: t.buyer } } as never)) as { contracts: { id: string; kind: string }[]; payments: unknown[] };
		expect(data.payments).toHaveLength(2);
		return data.contracts.map((c) => c.kind);
	};
	it('labels a subscription contract that has not been started yet', async () => {
		expect(await kinds(await setup())).toEqual(['subscription']);
	});
	it('leaves every other contract as it was', async () => {
		expect(await kinds(await setup('Payment'))).toEqual(['service']);
	});
});

d('one-time payment', () => {
	const intent = (t: Setup) => createBalanceIntent({ payment: t.first as unknown as OwnedPayment['payment'], contractId: t.contractId, currency: 'usd', accountId: t.account.id }, t.buyer, 'cus_1');
	it('is refused for a subscription contract, without creating a charge', async () => {
		await expect(intent(await setup())).rejects.toMatchObject({ status: 409 });
		expect(m.stripe.paymentIntents.create).not.toHaveBeenCalled();
	});
	it('still works for every other contract', async () => {
		await expect(intent(await setup('Payment'))).resolves.toMatchObject({ intentId: 'pi_once' });
	});
});

d('starting a custom subscription', () => {
	it('bills the Salesforce payment amount monthly', async () => {
		const t = await setup();
		expect(await startCustomSubscription(t.account.id, t.buyer, t.first.Id, 'https://app.test')).toEqual({ url: 'https://stripe.test/cs_new' });
		const [args] = m.stripe.checkout.sessions.create.mock.calls[0];
		expect(args.mode).toBe('subscription');
		expect(args.line_items[0].price_data).toMatchObject({ unit_amount: 88000, recurring: { interval: 'month' } });
		expect(args.subscription_data.metadata).toMatchObject({ kind: 'custom_subscription', sfdc_contract_id: t.contractId, sfdc_payment_id: t.first.Id });
	});
	it('returns the page already open instead of a second one', async () => {
		const t = await setup();
		m.sessions.push({ id: 'cs_open', status: 'open', url: 'https://stripe.test/open', amount_total: 90660, metadata: { ...session(t).metadata, fee_method: 'card' } });
		expect(await startCustomSubscription(t.account.id, t.buyer, t.first.Id, 'https://app.test')).toEqual({ url: 'https://stripe.test/open' });
		expect(m.stripe.checkout.sessions.create).not.toHaveBeenCalled();
	});
	it('refuses when Stripe already has a live subscription for the contract', async () => {
		const t = await setup();
		m.subs.push({ status: 'active', metadata: { sfdc_contract_id: t.contractId } });
		await expect(startCustomSubscription(t.account.id, t.buyer, t.first.Id, 'https://app.test')).rejects.toMatchObject({ status: 409 });
	});
	it('refuses a payment that is not requested, and hides other accounts', async () => {
		const t = await setup();
		await expect(startCustomSubscription(t.account.id, t.buyer, t.second.Id, 'https://app.test')).rejects.toMatchObject({ status: 409 });
		const other = await setup();
		expect(await getSubscriptionOffer(other.account.id, t.first.Id)).toBeNull();
		await expect(startCustomSubscription(other.account.id, other.buyer, t.first.Id, 'https://app.test')).rejects.toMatchObject({ status: 404 });
	});
	it('is offered on the account page and blocks standard plans', async () => {
		const t = await setup();
		const plan = await loadAccountCustomPlan(t.account.id);
		expect(plan.offer).toMatchObject({ paymentId: t.first.Id, amount: 880, services: ['Advertising'], endDate: END });
		expect(await standardPlanBlock(t.account.id)).toMatch(/ready/);
	});
});

d('a paid custom subscription', () => {
	it('sets the first payment to Paid and makes the contract the account plan, once', async () => {
		const t = await setup();
		const s = session(t);
		expect(await persistCustomSubscription(s)).toMatchObject({ syncStatus: 'synced' });
		await persistCustomSubscription(s);
		const paid = m.updated.filter((u) => u.object === 'Payment__c');
		expect(paid).toHaveLength(1);
		expect(paid[0]).toMatchObject({ id: t.first.Id, body: { Status__c: 'Paid', Total_Paid__c: 880, Stripe_Payment_Intent_Id__c: 'pi_first_' + invoiceSeq, Stripe_Checkout_Session_Id__c: s.id } });
		expect(t.second.Status__c).toBe('Not Active');
		expect(await local(t)).toMatchObject({ kind: 'subscription', status: 'active', sync_status: 'synced', stripe_subscription_id: s.subscription });
		expect(await getAccountSubscription(t.account.id)).toMatchObject({ custom: true, planName: 'Custom subscription', price: 880 });
		expect(m.stripe.subscriptions.update).toHaveBeenCalledWith(s.subscription, expect.objectContaining({ proration_behavior: 'none' }));
		expect(m.setAccount).toHaveBeenCalledWith(t.sfAccount, t.contractId, expect.anything());
		const plan = await loadAccountCustomPlan(t.account.id);
		expect(plan).toMatchObject({ offer: null, active: { paymentFailed: false } });
		expect((await getSubscriptionOffer(t.account.id, t.second.Id))?.status).toBe('active');
		expect(await standardPlanBlock(t.account.id)).toMatch(/custom subscription/);
	});
	it('stores one contract when the return page and the webhook run together', async () => {
		const t = await setup();
		const s = session(t);
		const results = await Promise.all([persistCustomSubscription(s), persistCustomSubscription(s)]);
		expect(results.map((r) => r?.syncStatus)).toEqual(['synced', 'synced']);
		const [{ n }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM service_contracts WHERE account_id = ${t.account.id}`;
		expect(n).toBe(1);
		expect(t.first.Status__c).toBe('Paid');
	});
	it('ends the standard plan it replaces, in Stripe too', async () => {
		const t = await setup();
		const [old] = await sql<{ id: string }[]>`
			INSERT INTO service_contracts (account_id, stripe_payment_intent_id, stripe_subscription_id, kind, amount_cents, currency, paid_at, start_date, end_date, status)
			VALUES (${t.account.id}, ${'checkout_session:' + uniq()}, 'sub_standard', 'subscription', 10000, 'usd', '2026-01-01', '2026-01-01', '2027-01-01', 'active') RETURNING id`;
		await sql`UPDATE accounts SET active_subscription_contract_id = ${old.id} WHERE id = ${t.account.id}`;
		await persistCustomSubscription(session(t));
		expect(m.stripe.subscriptions.cancel).toHaveBeenCalledWith('sub_standard');
		const [row] = await sql<{ status: string }[]>`SELECT status FROM service_contracts WHERE id = ${old.id}`;
		expect(row.status).toBe('cancelled');
	});
	it('asks for a retry when Salesforce rejects the update, and finishes on the retry', async () => {
		const t = await setup();
		const s = session(t);
		m.failPaymentUpdate = true;
		expect(await persistCustomSubscription(s)).toMatchObject({ syncStatus: 'failed', retry: true });
		expect(await local(t)).toMatchObject({ sync_status: 'failed' });
		m.failPaymentUpdate = false;
		expect(await persistCustomSubscription(s)).toMatchObject({ syncStatus: 'synced' });
		expect(t.first.Status__c).toBe('Paid');
	});
	it('ignores unpaid and unrelated sessions', async () => {
		const t = await setup();
		expect(await persistCustomSubscription(session(t, { payment_status: 'unpaid' }))).toBeNull();
		expect(await persistCustomSubscription(session(t, { metadata: { kind: 'subscription' } }))).toBeNull();
		expect(await local(t)).toBeUndefined();
	});
});

d('renewals and endings', () => {
	async function subscribed() {
		const t = await setup();
		const s = session(t);
		await persistCustomSubscription(s);
		m.updated.length = 0;
		return { ...t, sub: s.subscription as string };
	}
	const renewalCharge = (id: string) => m.stripe.invoices.retrieve.mockResolvedValue({ payments: { data: [{ payment: { type: 'payment_intent', payment_intent: id } }] } });

	it('settles the next unpaid payment, ignoring a repeat, then creates one when none is left', async () => {
		const t = await subscribed();
		const pi2 = 'pi_r2_' + uniq();
		renewalCharge(pi2);
		expect(await applyCustomRenewal(invoice(t.sub), 'evt_1')).toBe(true);
		await applyCustomRenewal(invoice(t.sub), 'evt_1');
		expect(m.updated.filter((u) => u.object === 'Payment__c' && u.body.Status__c === 'Paid')).toHaveLength(1);
		expect(t.second).toMatchObject({ Status__c: 'Paid', Stripe_Payment_Intent_Id__c: pi2, Stripe_Invoice_Id__c: expect.stringMatching(/^in_/) });
		expect(m.updated).toContainEqual({ object: 'ServiceContract', id: t.contractId, body: { Stripe_Subscription_Id__c: t.sub } });
		expect(m.created).toHaveLength(0);
		renewalCharge('pi_r3_' + uniq());
		await applyCustomRenewal(invoice(t.sub), 'evt_2');
		expect(m.created[0]).toMatchObject({ Status__c: 'Paid', Amount__c: 880, Service_Contract__c: t.contractId, Case__c: '500CASE000000001' });
	});
	it('throws so Stripe retries when Salesforce fails', async () => {
		const t = await subscribed();
		renewalCharge('pi_r_' + uniq());
		m.failPaymentUpdate = true;
		await expect(applyCustomRenewal(invoice(t.sub), 'evt')).rejects.toThrow();
		await expect(applyCustomRenewal(invoice('sub_unknown'), 'evt')).rejects.toThrow(/before its contract/);
	});
	it('does not read the planned end date as a cancellation', async () => {
		const t = await subscribed();
		const cancel_at = Math.floor(Date.parse(`${END}T23:59:59Z`) / 1000);
		expect(await handleSubscriptionUpdated({ id: t.sub, cancel_at_period_end: false, cancel_at })).toBe('unchanged');
		expect((await getAccountSubscription(t.account.id))?.cancelling).toBe(false);
	});
	it('cancels the Salesforce contract only when it ends early', async () => {
		const early = await subscribed();
		await handleSubscriptionEnded(early.sub);
		expect(m.cancelSf).toHaveBeenCalledWith(early.contractId, expect.anything());
		expect((await loadAccountCustomPlan(early.account.id)).endedOn).not.toBeNull();

		const done = await subscribed();
		await sql`UPDATE service_contracts SET end_date = CURRENT_DATE - 1 WHERE sfdc_service_contract_id = ${done.contractId}`;
		m.cancelSf.mockReset();
		await handleSubscriptionEnded(done.sub);
		expect(m.cancelSf).not.toHaveBeenCalled();
		expect(await getAccountSubscription(done.account.id)).toBeNull();
	});
	it('does not bring an ended subscription back on a late redelivery', async () => {
		const t = await setup();
		const s = session(t);
		await persistCustomSubscription(s);
		await handleSubscriptionEnded(s.subscription);
		await persistCustomSubscription(s);
		expect(await getAccountSubscription(t.account.id)).toBeNull();
	});
});

d('card processing fee on a subscription', () => {
	const start = async (method: 'card' | 'us_bank_account') => {
		const t = await setup();
		await startCustomSubscription(t.account.id, t.buyer, t.first.Id, 'https://app.test', method);
		return m.stripe.checkout.sessions.create.mock.calls[0][0];
	};
	it('adds the fee as its own monthly line for a card', async () => {
		const args = await start('card');
		expect(args.payment_method_types).toEqual(['card']);
		expect(args.line_items.map((l: any) => [l.price_data.unit_amount, l.price_data.recurring.interval])).toEqual([[88000, 'month'], [2660, 'month']]);
		expect(args.subscription_data.metadata).toMatchObject({ amount_cents: '88000', fee_cents: '2660', fee_method: 'card' });
	});
	it('charges none for a bank account', async () => {
		const args = await start('us_bank_account');
		expect(args.payment_method_types).toEqual(['us_bank_account']);
		expect(args.line_items).toHaveLength(1);
		expect(args.subscription_data.metadata.fee_cents).toBe('0');
	});
	it('records the price, not the fee, on the first payment and on renewals', async () => {
		const t = await setup();
		const s = session(t, { amount_total: 90660 });
		s.metadata.fee_cents = '2660';
		await persistCustomSubscription(s);
		expect(t.first).toMatchObject({ Status__c: 'Paid', Total_Paid__c: 880 });
		expect(await local(t)).toMatchObject({ amount_cents: '88000' });
		m.stripe.invoices.retrieve.mockResolvedValue({ payments: { data: [{ payment: { type: 'payment_intent', payment_intent: 'pi_fee_' + uniq() } }] } });
		const renewal = invoice(s.subscription, 90660);
		renewal.parent.subscription_details.metadata.fee_cents = '2660';
		await applyCustomRenewal(renewal, 'evt_fee');
		expect(t.second).toMatchObject({ Status__c: 'Paid', Total_Paid__c: 880 });
		expect(m.created).toHaveLength(0);
	});
});

d('a subscription paid from a bank account, without the webhook', () => {
	async function checkedOut(paymentStatus: 'paid' | 'unpaid', intentStatus: string) {
		const t = await setup();
		await sql`UPDATE accounts SET stripe_customer_id = ${'cus_' + uniq()} WHERE id = ${t.account.id}`;
		const id = 'sub_' + uniq();
		m.sessions.push(session(t, { mode: 'subscription', payment_status: paymentStatus, subscription: { id, status: 'active' }, invoice: 'in_' + id, created: 1_900_000_000 }));
		m.stripe.paymentIntents.retrieve.mockImplementation(async (pi: string) => ({ id: pi, status: intentStatus, amount: 88000, currency: 'usd', metadata: {}, created: 1_900_000_000, latest_charge: null, payment_method: 'pm_1' }));
		m.stripe.subscriptions.retrieve.mockResolvedValue({ status: 'active' });
		m.stripe.invoices.voidInvoice = vi.fn(async () => ({}));
		return { ...t, sub: id };
	}
	const page = async (t: Setup) => (await loadPaymentsPage({ locals: { user: t.buyer } } as never)) as { payments: { sfId: string; status: string }[] };
	const statusOf = async (t: Setup) => (await page(t)).payments.find((p) => p.sfId === t.first.Id)!.status;

	it('shows Processing, with nothing to pay, while the money is on its way', async () => {
		const t = await checkedOut('unpaid', 'processing');
		expect(await statusOf(t)).toBe('processing');
		expect(t.first.Status__c).toBe('Request Payment');
		expect(m.stripe.subscriptions.cancel).not.toHaveBeenCalled();
	});
	it('marks it Paid on the next visit once it settles, only once and without charging', async () => {
		const t = await checkedOut('paid', 'succeeded');
		expect(await statusOf(t)).toBe('paid');
		await syncStripePayments(t.account.id);
		expect(m.updated.filter((u) => u.object === 'Payment__c' && u.body.Status__c === 'Paid')).toHaveLength(1);
		expect(m.stripe.checkout.sessions.create).not.toHaveBeenCalled();
		expect(await local(t)).toMatchObject({ status: 'active', sync_status: 'synced', stripe_subscription_id: t.sub });
	});
	it('ends a subscription whose bank payment failed, so it can be started again', async () => {
		const t = await checkedOut('unpaid', 'requires_payment_method');
		expect(await statusOf(t)).toBe('ready');
		expect(m.stripe.subscriptions.cancel).toHaveBeenCalledWith(t.sub);
		expect(t.first.Status__c).toBe('Request Payment');
	});
	it('still renders when Stripe cannot be read', async () => {
		const t = await checkedOut('paid', 'succeeded');
		m.stripe.checkout.sessions.list.mockRejectedValue(new Error('down'));
		expect(await statusOf(t)).toBe('ready');
	});
});

d('a deposit balance paid from a bank account, without the webhook', () => {
	async function started(status: string) {
		const t = await setup('Payment');
		await sql`UPDATE accounts SET stripe_customer_id = ${'cus_' + uniq()} WHERE id = ${t.account.id}`;
		const pi = { id: 'pi_bal_' + uniq(), status, amount: 88000, currency: 'usd', created: 1_900_000_000, latest_charge: null, payment_method: 'pm_1', metadata: { kind: 'balance', payment_id: t.first.Id, account_id: t.account.id, base_cents: '88000' } };
		m.stripe.paymentIntents.list.mockResolvedValue({ data: [pi], has_more: false });
		m.stripe.paymentIntents.retrieve.mockResolvedValue(pi);
		return t;
	}
	it('is reported as processing until it settles', async () => {
		const t = await started('processing');
		expect((await syncStripePayments(t.account.id)).payments.get(t.first.Id)).toMatchObject({ kind: 'processing' });
		expect(t.first.Status__c).toBe('Request Payment');
	});
	it('is marked Paid once it has, and only once', async () => {
		const t = await started('succeeded');
		await syncStripePayments(t.account.id);
		await syncStripePayments(t.account.id);
		expect(t.first.Status__c).toBe('Paid');
		expect(m.updated.filter((u) => u.object === 'Payment__c')).toHaveLength(1);
	});
});
