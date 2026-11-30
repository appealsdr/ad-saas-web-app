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
