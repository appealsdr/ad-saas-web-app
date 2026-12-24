/**
 * Minimal SP-API client for the monitor: one request helper (timeout, retry on
 * 429/5xx with backoff, structured errors) plus the handful of operations the
 * jobs need. Read-only against Amazon EXCEPT createSubscription /
 * createDestination, which the jobs only call outside dry run.
 *
 * Auth: LWA access token in x-amz-access-token — SigV4 signing is no longer
 * required (verified 2026-11-20). Grantless operations (destinations) use a
 * client_credentials token with scope sellingpartnerapi::notifications.
 *
 * Every connected store authorized through the NA Seller Central consent page
 * (spapi.ts), so the NA endpoint is the default region.
 */
import { gunzipSync } from 'node:zlib';
import { getSpapiConfig } from '../spapi';
import { REGION_BASE_URL } from '../spapi_reports';
import type { FinanceItem, ListingIssueItem } from './detectors';
import { traceCall } from './trace';

const TOKEN_URL = 'https://api.amazon.com/auth/o2/token';
const REQUEST_TIMEOUT_MS = 20_000;

export class SpapiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string | undefined,
		readonly operation: string
	) {
		super(message);
		this.name = 'SpapiError';
	}
}

interface RequestOptions {
	accessToken: string;
	operation: string;
	method?: 'GET' | 'POST' | 'DELETE';
	path: string;
	query?: Record<string, string | number | undefined | null>;
	body?: unknown;
	region?: 'NA' | 'EU' | 'FE';
	maxRetries?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function spapiRequest<T>(opts: RequestOptions): Promise<T> {
	const base = REGION_BASE_URL[opts.region ?? 'NA'];
	const qs = new URLSearchParams();
	for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
	const q = qs.toString();
	const url = `${base}${opts.path}${q ? `?${q}` : ''}`;
	const maxRetries = opts.maxRetries ?? 2;

	for (let attempt = 0; ; attempt++) {
		const started = Date.now();
		const method = opts.method ?? 'GET';
		const call = (status: number | null, error: string | null) =>
			traceCall({ operation: opts.operation, method, path: opts.path, status, ms: Date.now() - started, error });
		const res = await fetch(url, {
			method,
			headers: {
				'x-amz-access-token': opts.accessToken,
				'content-type': 'application/json',
				'user-agent': 'appeals-doctor-monitor/1.0 (Language=TypeScript)'
			},
			body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		}).catch((e: unknown) => {
			call(null, e instanceof Error ? e.message : String(e));
			throw e;
		});
		const text = await res.text();
		call(res.status, res.ok ? null : text);
		if (res.ok) return (text ? JSON.parse(text) : {}) as T;

		const retryable = res.status === 429 || res.status >= 500;
		if (retryable && attempt < maxRetries) {
			await sleep(1000 * 2 ** attempt + Math.floor(Math.random() * 250));
			continue;
		}
		let code: string | undefined;
		let detail = text.slice(0, 500);
		try {
			const parsed = JSON.parse(text) as { errors?: { code?: string; message?: string }[] };
			code = parsed.errors?.[0]?.code;
			detail = parsed.errors?.map((e) => `${e.code}: ${e.message}`).join('; ') || detail;
		} catch {
			/* non-JSON body */
		}
		throw new SpapiError(`SP-API ${opts.operation} failed (${res.status}): ${detail}`, res.status, code, opts.operation);
	}
}

// ─── Grantless token (destinations) ───────────────────────────────────────

let grantless: { token: string; expiresAt: number } | null = null;

export async function getGrantlessToken(): Promise<string> {
	if (grantless && grantless.expiresAt - 60_000 > Date.now()) return grantless.token;
	const cfg = getSpapiConfig();
	const res = await fetch(TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'client_credentials',
			scope: 'sellingpartnerapi::notifications',
			client_id: cfg.clientId,
			client_secret: cfg.clientSecret
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`LWA grantless token failed (${res.status}): ${text.slice(0, 300)}`);
	const body = JSON.parse(text) as { access_token: string; expires_in: number };
	grantless = { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
	return grantless.token;
}

// ─── Reports (async: request now, collect on a later run) ─────────────────

export async function createReport(accessToken: string, reportType: string, marketplaceIds: string[]): Promise<string> {
	const res = await spapiRequest<{ reportId: string }>({
		accessToken, operation: 'createReport', method: 'POST', path: '/reports/2021-06-30/reports',
		body: { reportType, marketplaceIds }
	});
	return res.reportId;
}

export async function getReport(
	accessToken: string,
	reportId: string
): Promise<{ processingStatus: 'IN_QUEUE' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED' | 'FATAL'; reportDocumentId?: string }> {
	return spapiRequest({ accessToken, operation: 'getReport', path: `/reports/2021-06-30/reports/${encodeURIComponent(reportId)}` });
}

export async function downloadReportDocument(accessToken: string, reportDocumentId: string): Promise<string> {
	const doc = await spapiRequest<{ url: string; compressionAlgorithm?: 'GZIP' }>({
		accessToken, operation: 'getReportDocument', path: `/reports/2021-06-30/documents/${encodeURIComponent(reportDocumentId)}`
	});
	const res = await fetch(doc.url, { signal: AbortSignal.timeout(60_000) });
	if (!res.ok) throw new SpapiError(`Report document download failed (${res.status})`, res.status, undefined, 'downloadReportDocument');
	const buf = Buffer.from(await res.arrayBuffer());
	return doc.compressionAlgorithm === 'GZIP' ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
}

// ─── Listings Items: listings that currently have ERROR-level issues ──────

interface RawListing {
	sku: string;
	summaries?: { marketplaceId: string; asin?: string; itemName?: string; status?: string[] }[];
	issues?: {
		code: string;
		message: string;
		severity: 'ERROR' | 'WARNING' | 'INFO';
		categories?: string[];
		marketplaceIds?: string[];
		enforcements?: { actions?: { action: string }[]; exemption?: { status?: string } };
	}[];
}

export async function searchListingsWithIssues(
	accessToken: string,
	sellerId: string,
	marketplaceId: string,
	pageToken?: string
): Promise<{ items: ListingIssueItem[]; nextToken: string | null }> {
	const res = await spapiRequest<{ items?: RawListing[]; pagination?: { nextToken?: string } }>({
		accessToken, operation: 'searchListingsItems', path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}`,
		query: {
			marketplaceIds: marketplaceId,
			includedData: 'summaries,issues',
			withIssueSeverity: 'ERROR',
			pageSize: 20,
			pageToken
		}
	});
	const items: ListingIssueItem[] = (res.items ?? []).map((l) => {
		const summary = l.summaries?.find((s) => s.marketplaceId === marketplaceId) ?? l.summaries?.[0];
		return {
			marketplaceId,
			sku: l.sku,
			asin: summary?.asin ?? null,
			productName: summary?.itemName ?? null,
			issues: (l.issues ?? [])
				.filter((i) => !i.marketplaceIds || i.marketplaceIds.includes(marketplaceId))
				.map((i) => ({
					code: i.code,
					message: i.message ?? '',
					severity: i.severity,
					categories: i.categories ?? [],
					enforcementActions: (i.enforcements?.actions ?? []).map((a) => a.action),
					exemption: i.enforcements?.exemption?.status ?? null
				}))
		};
	});
	return { items, nextToken: res.pagination?.nextToken ?? null };
}

// ─── Detail for one listing / product (used to enrich an issue) ───────────

/** One listing: summaries, issues, offers and stock. Needs the Product Listing role. */
export function getListingsItem(accessToken: string, sellerId: string, sku: string, marketplaceId: string): Promise<unknown> {
	return spapiRequest<unknown>({
		accessToken, operation: 'getListingsItem', path: `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`,
		query: { marketplaceIds: marketplaceId, includedData: 'summaries,issues,offers,fulfillmentAvailability' }, maxRetries: 1
	});
}

/** The product's catalog page: brand, title, main image, sales rank. */
export function getCatalogItem(accessToken: string, asin: string, marketplaceId: string): Promise<unknown> {
	return spapiRequest<unknown>({
		accessToken, operation: 'getCatalogItem', path: `/catalog/2022-04-01/items/${encodeURIComponent(asin)}`,
		query: { marketplaceIds: marketplaceId, includedData: 'summaries,images,salesRanks' }, maxRetries: 1
	});
}

/** Whether the seller may list this ASIN, and how to get approval when not. */
export function getListingsRestrictions(accessToken: string, asin: string, sellerId: string, marketplaceId: string): Promise<unknown> {
	return spapiRequest<unknown>({
		accessToken, operation: 'getListingsRestrictions', path: '/listings/2021-08-01/restrictions',
		query: { asin, sellerId, marketplaceIds: marketplaceId }, maxRetries: 1
	});
}

// ─── Detail for one order (used to enrich claims and chargebacks) ─────────

/** The money trail of one order: sale, refund, claim, chargeback, fees. Needs the Finance and Accounting role. */
export function listFinancialEventsByOrderId(accessToken: string, orderId: string): Promise<unknown> {
	return spapiRequest<unknown>({
		accessToken, operation: 'listFinancialEventsByOrderId', path: `/finances/v0/orders/${encodeURIComponent(orderId)}/financialEvents`, query: { MaxResultsPerPage: 100 }, maxRetries: 1
	});
}

/** The order's own facts. Needs the Inventory and Order Tracking role. Buyer fields are never read. */
export function getOrder(accessToken: string, orderId: string): Promise<unknown> {
	return spapiRequest<unknown>({ accessToken, operation: 'getOrder', path: `/orders/v0/orders/${encodeURIComponent(orderId)}`, maxRetries: 1 });
}

export function getOrderItems(accessToken: string, orderId: string): Promise<unknown> {
	return spapiRequest<unknown>({ accessToken, operation: 'getOrderItems', path: `/orders/v0/orders/${encodeURIComponent(orderId)}/orderItems`, maxRetries: 1 });
}

// ─── Finances: A-to-z claims + chargebacks charged to the seller ─────────

type RawShipmentEvent = Record<string, unknown> & { AmazonOrderId?: string; PostedDate?: string; MarketplaceName?: string };

function sumCharges(ev: RawShipmentEvent): { amount: number | null; currency: string | null } {
	let amount = 0;
	let currency: string | null = null;
	let any = false;
	const lists = ['ShipmentItemAdjustmentList', 'ShipmentItemList'];
	const charges = ['ItemChargeAdjustmentList', 'ItemChargeList', 'ItemFeeAdjustmentList', 'ItemFeeList'];
	for (const l of lists) {
		for (const item of (ev[l] as Record<string, unknown>[] | undefined) ?? []) {
			for (const c of charges) {
				for (const ch of (item[c] as { ChargeAmount?: { CurrencyAmount?: number; CurrencyCode?: string }; FeeAmount?: { CurrencyAmount?: number; CurrencyCode?: string } }[] | undefined) ?? []) {
					const money = ch.ChargeAmount ?? ch.FeeAmount;
					if (typeof money?.CurrencyAmount === 'number') {
						amount += money.CurrencyAmount;
						currency = money.CurrencyCode ?? currency;
						any = true;
					}
				}
			}
		}
	}
	return { amount: any ? Math.round(amount * 100) / 100 : null, currency };
}

function toFinanceItem(ev: RawShipmentEvent): FinanceItem {
	const { amount, currency } = sumCharges(ev);
	return { orderId: ev.AmazonOrderId ?? null, postedDate: ev.PostedDate ?? null, amount, currency, marketplace: ev.MarketplaceName ?? null };
}

export async function listClaimAndChargebackEvents(
	accessToken: string,
	postedAfter: Date,
	postedBefore: Date,
	nextToken?: string
): Promise<{ guaranteeClaims: FinanceItem[]; chargebacks: FinanceItem[]; nextToken: string | null }> {
	const res = await spapiRequest<{
		payload?: { NextToken?: string; FinancialEvents?: { GuaranteeClaimEventList?: RawShipmentEvent[]; ChargebackEventList?: RawShipmentEvent[] } };
	}>({
		accessToken, operation: 'listFinancialEvents', path: '/finances/v0/financialEvents',
		query: nextToken
			? { NextToken: nextToken }
			: { PostedAfter: postedAfter.toISOString(), PostedBefore: postedBefore.toISOString(), MaxResultsPerPage: 100 }
	});
	const fe = res.payload?.FinancialEvents ?? {};
	return {
		guaranteeClaims: (fe.GuaranteeClaimEventList ?? []).map(toFinanceItem),
		chargebacks: (fe.ChargebackEventList ?? []).map(toFinanceItem),
		nextToken: res.payload?.NextToken ?? null
	};
}

// ─── Notifications API ────────────────────────────────────────────────────

export interface Subscription {
	subscriptionId: string;
	payloadVersion: string;
	destinationId: string;
}

/** Seller-scoped. null = not subscribed. */
export async function getSubscription(accessToken: string, notificationType: string): Promise<Subscription | null> {
	try {
		const res = await spapiRequest<{ payload?: Subscription }>({
			accessToken, operation: 'getSubscription', path: `/notifications/v1/subscriptions/${encodeURIComponent(notificationType)}`
		});
		return res.payload ?? null;
	} catch (e) {
		if (e instanceof SpapiError && e.status === 404) return null;
		throw e;
	}
}

/** Seller-scoped — never called in dry run. */
export async function createSubscription(
	accessToken: string,
	notificationType: string,
	args: { payloadVersion: string; destinationId: string }
): Promise<Subscription> {
	const res = await spapiRequest<{ payload: Subscription }>({
		accessToken, operation: 'createSubscription', method: 'POST',
		path: `/notifications/v1/subscriptions/${encodeURIComponent(notificationType)}`,
		body: { payloadVersion: args.payloadVersion, destinationId: args.destinationId }
	});
	return res.payload;
}

/** Grantless — one-time setup (scripts/spn-setup or an admin action). */
export async function createDestination(
	name: string,
	resourceSpecification: { sqs: { arn: string } } | { eventBridge: { region: string; accountId: string } }
): Promise<{ destinationId: string; name: string }> {
	const res = await spapiRequest<{ payload: { destinationId: string; name: string } }>({
		accessToken: await getGrantlessToken(), operation: 'createDestination', method: 'POST',
		path: '/notifications/v1/destinations', body: { name, resourceSpecification }
	});
	return res.payload;
}

export async function getDestinations(): Promise<{ destinationId: string; name: string; resource: unknown }[]> {
	const res = await spapiRequest<{ payload?: { destinationId: string; name: string; resource: unknown }[] }>({
		accessToken: await getGrantlessToken(), operation: 'getDestinations', path: '/notifications/v1/destinations'
	});
	return res.payload ?? [];
}
