/**
 * SP-API Notifications (SPN) — notification type registry + message parsing.
 * Pure module (no env, no I/O) so it is fully unit-testable.
 *
 * Verified against developer-docs.amazon (notification-type-values,
 * role-mappings-for-types) on 2026-11-20:
 *   - ACCOUNT_STATUS_CHANGED is delivered to SQS; the LISTINGS_ITEM_* types are
 *     EventBridge ONLY. We therefore run two destinations and route the
 *     EventBridge partner events into the same SQS queue with an EventBridge
 *     rule, so the app polls exactly one queue.
 *   - Envelope casing differs by type: ACCOUNT_STATUS_CHANGED, PRICING_HEALTH and
 *     REPORT_PROCESSING_FINISHED use camelCase (notificationType,
 *     notificationMetadata.notificationId…), most others PascalCase. Every
 *     lookup here is case-insensitive.
 *   - ACCOUNT_STATUS_CHANGED carries NO seller id and NO marketplace id — the
 *     store is resolved from notificationMetadata.subscriptionId, which is why
 *     spapi_subscriptions stores every subscription id we create.
 */

export type SpnDestination = 'SQS' | 'EVENTBRIDGE';

export interface SpnTypeDef {
	type: string;
	destination: SpnDestination;
	/** payloadVersion to send on createSubscription. */
	payloadVersion: string;
	role: string;
	purpose: string;
}

export const SPN_TYPES: Record<string, SpnTypeDef> = {
	ACCOUNT_STATUS_CHANGED: {
		type: 'ACCOUNT_STATUS_CHANGED', destination: 'SQS', payloadVersion: '2021-01-01', role: 'Selling Partner Insights',
		purpose: 'Account health NORMAL / AT_RISK / DEACTIVATED (whole account).'
	},
	LISTINGS_ITEM_ISSUES_CHANGE: {
		type: 'LISTINGS_ITEM_ISSUES_CHANGE', destination: 'EVENTBRIDGE', payloadVersion: '2023-12-13', role: 'Product Listing',
		purpose: 'Listing issues created / fixed / changed, with enforcement actions.'
	},
	LISTINGS_ITEM_STATUS_CHANGE: {
		type: 'LISTINGS_ITEM_STATUS_CHANGE', destination: 'EVENTBRIDGE', payloadVersion: '1.0', role: 'Product Listing',
		purpose: 'Listing became / stopped being buyable or discoverable, or was deleted.'
	},
	BRANDED_ITEM_CONTENT_CHANGE: {
		type: 'BRANDED_ITEM_CONTENT_CHANGE', destination: 'EVENTBRIDGE', payloadVersion: '1.0', role: 'Product Listing',
		purpose: 'Content changed on an ASIN the seller is brand owner of (brand protection).'
	},
	PRICING_HEALTH: {
		type: 'PRICING_HEALTH', destination: 'SQS', payloadVersion: '1.0', role: 'Pricing',
		purpose: 'Offer lost Featured Offer eligibility because of pricing.'
	},
	REPORT_PROCESSING_FINISHED: {
		// Docs header says 1.0 but the payload schema/example is 2020-09-04 — confirm on first subscription.
		type: 'REPORT_PROCESSING_FINISHED', destination: 'SQS', payloadVersion: '2020-09-04', role: 'Selling Partner Insights',
		purpose: 'A requested report is ready (lets the scan skip polling).'
	},
	FBA_INVENTORY_AVAILABILITY_CHANGES: {
		type: 'FBA_INVENTORY_AVAILABILITY_CHANGES', destination: 'SQS', payloadVersion: '1.0', role: 'Amazon Fulfillment',
		purpose: 'FBA inventory availability changed.'
	}
};

export type AccountStatus = 'NORMAL' | 'AT_RISK' | 'DEACTIVATED';

export interface ParsedNotification {
	notificationId: string;
	notificationType: string;
	transport: 'SQS' | 'EVENTBRIDGE';
	payloadVersion: string | null;
	eventTime: string | null;
	subscriptionId: string | null;
	/** Present for most listing types; ABSENT for ACCOUNT_STATUS_CHANGED. */
	sellerId: string | null;
	payload: Record<string, unknown>;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Case-insensitive property lookup (first matching name wins). */
export function pick(obj: unknown, ...names: string[]): unknown {
	if (!isObj(obj)) return undefined;
	const wanted = names.map((n) => n.toLowerCase());
	for (const w of wanted) {
		for (const k of Object.keys(obj)) if (k.toLowerCase() === w) return obj[k];
	}
	return undefined;
}

function pickStr(obj: unknown, ...names: string[]): string | null {
	const v = pick(obj, ...names);
	return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Parse an SQS message body into a notification. Handles:
 *   - a direct SQS delivery (NotificationType / notificationType envelope)
 *   - an EventBridge event forwarded to SQS by a rule ({ "detail-type", "source", "detail" })
 * Returns null for anything unrecognisable (the caller dead-letters it).
 */
export function parseNotificationMessage(body: string): ParsedNotification | null {
	let root: unknown;
	try {
		root = JSON.parse(body);
	} catch {
		return null;
	}
	if (!isObj(root)) return null;

	// EventBridge envelope
	const detailType = pickStr(root, 'detail-type');
	const detail = pick(root, 'detail');
	if (detailType && isObj(detail)) {
		// The notification may be nested as a full envelope inside detail, or detail may be the payload itself.
		const innerPayload = pick(detail, 'payload');
		const meta = pick(detail, 'notificationMetadata');
		const payload = isObj(innerPayload) ? innerPayload : detail;
		const notificationId = pickStr(meta, 'notificationId') ?? pickStr(root, 'id');
		if (!notificationId) return null;
		return {
			notificationId,
			notificationType: pickStr(detail, 'notificationType') ?? detailType,
			transport: 'EVENTBRIDGE',
			payloadVersion: pickStr(detail, 'payloadVersion'),
			eventTime: pickStr(detail, 'eventTime') ?? pickStr(root, 'time'),
			subscriptionId: pickStr(meta, 'subscriptionId'),
			sellerId: findSellerId(payload),
			payload
		};
	}

	// Direct SQS envelope
	const type = pickStr(root, 'notificationType');
	const meta = pick(root, 'notificationMetadata');
	const notificationId = pickStr(meta, 'notificationId');
	const payload = pick(root, 'payload');
	if (!type || !notificationId || !isObj(payload)) return null;
	return {
		notificationId,
		notificationType: type,
		transport: 'SQS',
		payloadVersion: pickStr(root, 'payloadVersion'),
		eventTime: pickStr(root, 'eventTime'),
		subscriptionId: pickStr(meta, 'subscriptionId'),
		sellerId: findSellerId(payload),
		payload
	};
}

/** SellerId at the payload's top level or one level down (e.g. payload.itemIssuesChange.sellerId). */
function findSellerId(payload: Obj): string | null {
	const direct = pickStr(payload, 'sellerId', 'merchantId', 'sellingPartnerId');
	if (direct) return direct;
	for (const v of Object.values(payload)) {
		const nested = pickStr(v, 'sellerId', 'merchantId', 'sellingPartnerId');
		if (nested) return nested;
	}
	return null;
}

export function normalizeAccountStatus(raw: unknown): AccountStatus | null {
	if (typeof raw !== 'string') return null;
	const v = raw.trim().toUpperCase();
	if (v === 'NORMAL' || v === 'AT_RISK' || v === 'DEACTIVATED') return v;
	// The report schema example shows SUSPENDED although it is not in the enum.
	if (v === 'SUSPENDED') return 'DEACTIVATED';
	return null;
}

/** payload.accountStatusChangeNotification.{previousAccountStatus, currentAccountStatus} */
export function readAccountStatusChange(
	payload: Obj
): { previous: AccountStatus | null; current: AccountStatus } | null {
	const n = pick(payload, 'accountStatusChangeNotification') ?? payload;
	const current = normalizeAccountStatus(pick(n, 'currentAccountStatus'));
	if (!current) return null;
	return { previous: normalizeAccountStatus(pick(n, 'previousAccountStatus')), current };
}

export const ACCOUNT_STATUS_RANK: Record<AccountStatus, number> = { NORMAL: 0, AT_RISK: 1, DEACTIVATED: 2 };
