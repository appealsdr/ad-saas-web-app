# Custom subscription billing

A Salesforce `ServiceContract` with `Contract_Type__c = Subscription` is billed monthly instead of once.
Code: `src/lib/server/custom_billing.ts`. Tests: `tests/admin/custom_billing.test.ts`.

## Flow

1. A `Payment__c` on the contract set to **Request Payment** appears on the dashboard and Payments page, as any payment does.
2. **Pay** opens `/payments/subscribe/<payment id>`. The account page also shows **Your plan is ready**.
3. **Subscribe** opens Stripe Checkout: a monthly subscription for that payment's amount (no card fee added).
4. When paid, that `Payment__c` is set to **Paid**, the contract becomes the account's plan, and any plan it replaces is cancelled in Stripe.
5. Each monthly renewal sets the next unpaid `Payment__c` of the same amount to **Paid**, or creates one if none is left.
6. Stripe stops billing at the contract's `EndDate`. Without an end date it continues until cancelled.

## Rules

- A subscription contract can never be paid with the one-time payment form.
- One custom subscription per account. Standard plans cannot be bought while one is agreed or active.
- The client can update the payment method but not cancel; staff cancel in Stripe.

## Needed in each environment

- No database migration.
- The Salesforce integration user can read `ServiceContract.Contract_Type__c` and update `Payment__c` and `ServiceContract`.
- The Stripe webhook sends `checkout.session.completed`, `invoice.payment_succeeded`, `customer.subscription.updated` and `customer.subscription.deleted`.
- The Stripe Billing Portal is enabled (used to update the payment method).

## Matching Stripe with Salesforce

Applies to custom and standard subscriptions (`src/lib/server/payments/stripe_refs.ts`). Create these fields and give the integration user read and write access:

| Object | Field | Type | Holds |
|---|---|---|---|
| `ServiceContract` | `Stripe_Subscription_Id__c` | Text(255), External ID, unique | `sub_…` |
| `ServiceContract` | `Stripe_Customer_Id__c` | Text(255) | `cus_…` |
| `Payment__c` | `Stripe_Invoice_Id__c` | Text(255), External ID, unique | `in_…`, one per billing period |
| `Payment__c` | `Stripe_Charge_Id__c` | Text(255) | `ch_…` |
| `Payment__c` | `Stripe_Receipt_Email__c` | Email | Receipt address |
| `Payment__c` | `Stripe_Payment_Method_Type__c` | Text(40) | `card` and similar |

Existing fields also filled: `Stripe_Payment_Intent_Id__c`, `Payment_Method__c`.

To compare, match the subscription id to the contract and the invoice id to the payment, then check amount and date:

```sql
SELECT Name, Stripe_Invoice_Id__c, Amount__c, PaidAt__c, Service_Contract__r.Stripe_Subscription_Id__c
FROM Payment__c WHERE Stripe_Invoice_Id__c != null ORDER BY PaidAt__c DESC
```

A missing field or permission does not stop payments. It is logged under `stripe.sf_sync`, and the new values of that record stay empty (all fields written in the same update). Records created earlier are not backfilled.

## Stripe webhook setup

1. In the Stripe mode whose keys the environment uses, open **Developers → Webhooks** and add or edit the endpoint `<app origin>/api/stripe/webhook`.
2. API version `2026-05-27.dahlia`.
3. Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.payment_succeeded`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`.
4. Put the signing secret in `STRIPE_WEBHOOK_SECRET` and redeploy.
5. In Stripe's delivery log, a real event must return 200. Failed deliveries are retried by Stripe.
