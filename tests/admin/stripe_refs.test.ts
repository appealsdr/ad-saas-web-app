/** Stripe identifiers copied to Salesforce for subscriptions, and standard-plan renewals. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
	payments: [] as Record<string, any>[],
	updated: [] as { object: string; id: string; body: Record<string, unknown> }[],
	created: [] as Record<string, unknown>[],
	updateError: null as null | ((body: Record<string, unknown>) => Error | null),
	createFails: false,
	event: null as any
}));
vi.mock('$lib/server/salesforce/client', async () => {
	const actual = await vi.importActual<typeof import('$lib/server/salesforce/client')>('$lib/server/salesforce/client');
	return {
		...actual,
		sfdcQuery: vi.fn(async (soql: string) => {
			let records: unknown[] = [];
			if (soql.includes('Case__c != null')) records = m.payments.filter((p) => p.Case__c);
			else if (soql.includes('Order_Ref__c =')) records = m.payments.filter((p) => p.Order_Ref__c && soql.includes(`'${p.Order_Ref__c}'`));
			else if (soql.includes('Stripe_Payment_Intent_Id__c IN')) records = m.payments.filter((p) => p.Stripe_Payment_Intent_Id__c && soql.includes(`'${p.Stripe_Payment_Intent_Id__c}'`));
			return { records, done: true, totalSize: records.length };
		}),
		sobjectUpdate: vi.fn(async (object: string, id: string, body: Record<string, unknown>) => {
			const e = m.updateError?.(body);
			if (e) throw e;
			m.updated.push({ object, id, body });
		}),
		sobjectCreate: vi.fn(async (_o: string, body: Record<string, unknown>) => {
			if (m.createFails) throw new Error('flow failed');
			m.created.push(body);
			const id = `a0UNEW${String(m.created.length).padStart(12, '0')}`;
			m.payments.push({ Id: id, ...body });
			return { success: true, id, errors: [] };
		})
	};
});
vi.mock('$lib/server/stripe', () => ({
	getStripe: () => ({
		webhooks: { constructEvent: () => m.event },
		invoices: { retrieve: async (id: string) => ({ id, customer: 'cus_9', customer_email: 'bill@client.test', payments: { data: [{ payment: { type: 'payment_intent', payment_intent: 'pi_' + id } }] } }) },
		paymentIntents: { retrieve: async (id: string) => ({ id, payment_method: 'pm_9', receipt_email: null, latest_charge: { id: 'ch_9', payment_method_details: { type: 'card' }, billing_details: { email: 'card@client.test' } } }) }
	})
}));
vi.mock('$env/dynamic/private', () => ({ env: { ...process.env, STRIPE_WEBHOOK_SECRET: 'whsec_test' } }));

import { sql } from '$lib/server/db';
import { SalesforceApiError } from '$lib/server/salesforce/client';
import { syncCheckoutRefs } from '$lib/server/payments/stripe_refs';
import { POST } from '../../src/routes/api/stripe/webhook/+server';
import { hasDb, makeAccount, uniq } from '../setup/db';

const d = describe.skipIf(!hasDb);
beforeEach(() => Object.assign(m, { payments: [], updated: [], created: [], updateError: null, createFails: false }));

async function standard() {
	const account = await makeAccount();
	const sub = 'sub_' + uniq() + uniq();
	const sf = '810' + (uniq() + uniq()).slice(0, 15).padEnd(15, 'A');
	const [c] = await sql<{ id: string }[]>`
		INSERT INTO service_contracts (account_id, stripe_payment_intent_id, stripe_subscription_id, kind, amount_cents, currency, paid_at, start_date, end_date, status, sfdc_service_contract_id)
		VALUES (${account.id}, ${'checkout_session:cs_' + sub}, ${sub}, 'subscription', 120000, 'usd', now(), '2026-01-01', '2027-01-01', 'active', ${sf}) RETURNING id`;
	return { sub, sf, contractId: c.id };
}
function renewal(sub: string) {
	m.event = { id: 'evt_' + uniq() + uniq(), type: 'invoice.payment_succeeded', data: { object: { id: 'in_' + uniq(), billing_reason: 'subscription_cycle', amount_paid: 120000, currency: 'usd', customer: 'cus_9', parent: { subscription_details: { subscription: sub } } } } };
	const deliver = () => POST({ request: new Request('http://app.test/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': 's' }, body: '{}' }) } as never);
	return { invoice: m.event.data.object.id as string, deliver };
}
const merged = (object: string) => Object.assign({}, ...m.updated.filter((u) => u.object === object).map((u) => u.body));

d('standard plan renewal', () => {
	it('stores the charge with its Stripe identifiers and the contract’s case', async () => {
		const t = await standard();
		m.payments.push({ Id: 'a0UOLD000000000001', Case__c: '500CASE000000001' });
		const r = renewal(t.sub);
		expect((await r.deliver()).status).toBe(200);
		expect(m.created).toHaveLength(1);
		expect(m.created[0]).toMatchObject({ Stripe_Payment_Intent_Id__c: 'pi_' + r.invoice, Case__c: '500CASE000000001', Amount__c: 1200 });
		expect(merged('Payment__c')).toMatchObject({
			Stripe_Invoice_Id__c: r.invoice, Stripe_Charge_Id__c: 'ch_9', Payment_Method__c: 'pm_9',
			Stripe_Payment_Method_Type__c: 'card', Stripe_Receipt_Email__c: 'card@client.test'
		});
		expect(merged('ServiceContract')).toEqual({ Stripe_Subscription_Id__c: t.sub, Stripe_Customer_Id__c: 'cus_9' });
	});
	it('fails the delivery when Salesforce refuses the payment, and the retry stores it once', async () => {
		const t = await standard();
		const r = renewal(t.sub);
		m.createFails = true;
		await expect(r.deliver()).rejects.toMatchObject({ status: 500 });
		m.createFails = false;
		await r.deliver();
		m.event.id = 'evt_again_' + uniq();
		await r.deliver();
		expect(m.created).toHaveLength(1);
	});
	it('keeps the payment when a new field does not exist, but retries a passing failure', async () => {
		const t = await standard();
		const r = renewal(t.sub);
		m.updateError = (b) => ('Stripe_Invoice_Id__c' in b ? new SalesforceApiError('No such column', 400, 'INVALID_FIELD') : null);
		expect((await r.deliver()).status).toBe(200);
		expect(merged('Payment__c')).toMatchObject({ Payment_Method__c: 'pm_9' });

		const again = renewal(t.sub);
		m.updateError = () => new SalesforceApiError('busy', 503);
		await expect(again.deliver()).rejects.toThrow('busy');
		m.updateError = null;
		await again.deliver();
		expect(m.created).toHaveLength(2);
	});
});

d('first payment of a standard plan', () => {
	it('replaces the placeholder reference with the real Stripe identifiers', async () => {
		const t = await standard();
		m.payments.push({ Id: 'a0UFIRST0000000001', Order_Ref__c: `${t.contractId}:checkout` });
		await syncCheckoutRefs({ metadata: { kind: 'subscription' }, payment_status: 'paid', subscription: t.sub, invoice: 'in_first', customer: 'cus_9' } as never);
		expect(m.updated.filter((u) => u.id === 'a0UFIRST0000000001')[0].body).toEqual({ Stripe_Payment_Intent_Id__c: 'pi_in_first', Payment_Method__c: 'pm_9' });
		expect(merged('ServiceContract')).toMatchObject({ Stripe_Subscription_Id__c: t.sub });
	});
	it('ignores other and unpaid sessions', async () => {
		const t = await standard();
		await syncCheckoutRefs({ metadata: { kind: 'service' }, payment_status: 'paid', subscription: t.sub } as never);
		await syncCheckoutRefs({ metadata: { kind: 'subscription' }, payment_status: 'unpaid', subscription: t.sub } as never);
		expect(m.updated).toHaveLength(0);
	});
});
