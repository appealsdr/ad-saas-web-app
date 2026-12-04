/**
 * `service_contracts.stripe_payment_intent_id` of a custom (Salesforce-agreed, monthly) subscription starts
 * with this. Kept apart from custom_billing.ts so low-level modules can recognise one without importing it.
 */
export const CUSTOM_KEY_PREFIX = 'custom_subscription:';

export const isCustomSubscriptionKey = (key: string | null | undefined): boolean => !!key?.startsWith(CUSTOM_KEY_PREFIX);
