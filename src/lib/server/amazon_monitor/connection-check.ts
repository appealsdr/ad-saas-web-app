/**
 * Job: spapi-connection-check (daily).
 *
 * For each store holding an SP-API grant:
 *   1. Force an LWA refresh (proves the seller authorization still exists —
 *      a cached access token could hide a revocation for up to an hour).
 *   2. Call getMarketplaceParticipations (proves data-plane access + role).
 *   3. Verify every configured SPN subscription with getSubscription; if one
 *      is missing and SPN_SELF_HEAL is on (and not dry run), recreate it.
 *   4. Record health on store_amazon_health; on a state change, append a
 *      spapi_connection_events row.
 *   5. Push status to Store__c and events to Amazon_Connection_Event__c
 *      (only when SPAPI_MONITOR_SYNC_SALESFORCE and not dry run). A Salesforce
 *      Flow on that object alerts the account team when Event = Lost.
 */
import { syncStoreAccessToSalesforce } from '../salesforce/store-access';
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import { fetchMarketplaceParticipations } from '../spapi';
import { canAffectCustomers, canWriteSalesforce, spnDestinationFor } from './config';
import { changed, recordChanges } from './changes';
import { lwaRefresh } from './tokens';
import { timed, traceStep } from './trace';
import {
	authorizationRenewal,
	classifyProbeError,
	MonitorConfigError,
	nextSpapiHealth,
	spnEvent,
	spnHealthFrom,
	type ConnectionEventName,
	type ProbeOutcome,
	type SpapiHealth,
	type SpnHealth
} from './connection-health';
import { batchResult, ensureHealthRow, nextStoreBatch, type JobBatchResult, type JobContext, type MonitoredStore } from './jobs';
import { createSubscription, getSubscription } from './spapi-client';
import { SPN_TYPES } from './spn-types';
import { syncStoreStatus, upsertConnectionEvent } from './salesforce-sync';

async function recordEvent(storeId: string, channel: 'spapi' | 'spn', event: ConnectionEventName, prev: string | null, next: string, detail: string | null) {
	await sql`
		INSERT INTO spapi_connection_events (store_id, channel, event, previous_status, new_status, detail)
		VALUES (${storeId}, ${channel}, ${event}, ${prev}, ${next}, ${detail ? detail.slice(0, 2000) : null})
	`;
}

async function probeSpapi(ctx: JobContext, store: MonitoredStore): Promise<{ outcome: ProbeOutcome; accessToken: string | null; participations: unknown }> {
	try {
		const tokens = await lwaRefresh(store.refreshToken);
		if (canAffectCustomers(ctx.cfg)) {
			const expiresAt = new Date(Date.now() + tokens.expires_in * 1000);
			await sql`UPDATE stores SET spapi_access_token = ${tokens.access_token}, spapi_access_token_expires_at = ${expiresAt} WHERE id = ${store.id}`;
		}
		const participations = await timed('getMarketplaceParticipations', 'GET', '/sellers/v1/marketplaceParticipations', () => fetchMarketplaceParticipations(tokens.access_token));
		return { outcome: { kind: 'ok' }, accessToken: tokens.access_token, participations };
	} catch (e) {
		return { outcome: classifyProbeError(e), accessToken: null, participations: null };
	}
}

async function checkSpn(ctx: JobContext, store: MonitoredStore, accessToken: string) {
	const results: { type: string; status: 'active' | 'missing' | 'error' }[] = [];
	for (const type of ctx.cfg.spn.notificationTypes) {
		const def = SPN_TYPES[type];
		const destinationId = spnDestinationFor(ctx.cfg.spn, type);
		if (!def || !destinationId) continue; // reported by validateMonitorConfig
		let status: 'active' | 'missing' | 'error' = 'error';
		let subscriptionId: string | null = null;
		let lastError: string | null = null;
		try {
			const sub = await getSubscription(accessToken, type);
			if (sub && sub.destinationId === destinationId) {
				status = 'active';
				subscriptionId = sub.subscriptionId;
			} else if (ctx.cfg.spn.selfHeal && !ctx.cfg.dryRun && !sub) {
				const created = await createSubscription(accessToken, type, { payloadVersion: def.payloadVersion, destinationId });
				status = 'active';
				subscriptionId = created.subscriptionId;
				ctx.bump('spn_subscriptions_created');
			} else {
				status = 'missing';
				subscriptionId = sub?.subscriptionId ?? null;
				lastError = sub ? `subscribed to destination ${sub.destinationId}, expected ${destinationId}` : 'not subscribed';
				if (ctx.cfg.dryRun && !sub) ctx.note('spn_would_subscribe', `${store.id}:${type}`);
			}
		} catch (e) {
			lastError = describeError(e).errorMessage.slice(0, 500);
			ctx.bump('spn_check_errors');
		}
		results.push({ type, status });
		await sql`
			INSERT INTO spapi_subscriptions (store_id, notification_type, subscription_id, destination_id, status, last_verified_at, last_error)
			VALUES (${store.id}, ${type}, ${subscriptionId}, ${destinationId}, ${status}, now(), ${lastError})
			ON CONFLICT (store_id, notification_type) DO UPDATE
			  SET subscription_id = COALESCE(EXCLUDED.subscription_id, spapi_subscriptions.subscription_id),
			      destination_id = EXCLUDED.destination_id, status = EXCLUDED.status,
			      last_verified_at = now(), last_error = EXCLUDED.last_error
		`;
	}
	return results;
}

export async function checkStore(ctx: JobContext, store: MonitoredStore): Promise<void> {
	const prev = await ensureHealthRow(store.id);
	const { outcome, accessToken } = await probeSpapi(ctx, store);
	if (outcome.kind === 'config') throw new MonitorConfigError(outcome.message);

	const t = nextSpapiHealth({ health: prev.spapi_health as SpapiHealth, failureCount: prev.spapi_failure_count }, outcome, ctx.cfg.lostAfterFailures);
	ctx.bump(`spapi_${t.health}`);
	traceStep('Connection', t.health === 'healthy' ? 'ok' : t.health === 'lost' ? 'error' : 'warn',
		outcome.kind === 'ok' ? 'Amazon accepted the seller authorization and answered.' : `${t.health}: ${t.error ?? t.errorCode ?? 'unknown error'}`);
	if (t.event) {
		await recordEvent(store.id, 'spapi', t.event, prev.spapi_health, t.health, t.error);
		ctx.bump(`event_${t.event}`);
	}

	// Renewal reminder
	const [lastWarn] = await sql<{ at: Date }[]>`
		SELECT max(occurred_at) AS at FROM spapi_connection_events WHERE store_id = ${store.id} AND event = 'expiring'
	`;
	const renewal = authorizationRenewal({
		connectedAt: store.spapiConnectedAt, ttlDays: ctx.cfg.authorizationTtlDays, warnDays: ctx.cfg.authorizationWarnDays,
		now: new Date(), lastWarnedAt: lastWarn?.at ?? null
	});
	if (renewal.warn && t.health === 'healthy') {
		await recordEvent(store.id, 'spapi', 'expiring', t.health, t.health, `Seller authorization renewal due ${renewal.dueAt?.toISOString().slice(0, 10)} — ask the seller to re-authorize from the store page.`);
		ctx.bump('event_expiring');
	}

	// SPN
	let spnHealth: SpnHealth = ctx.cfg.spn.enabled ? (prev.spn_health as SpnHealth) : 'disabled';
	if (ctx.cfg.spn.enabled && accessToken) {
		const subs = await checkSpn(ctx, store, accessToken);
		for (const s of subs) traceStep('Notifications', s.status === 'active' ? 'ok' : 'warn', `${s.type}: ${s.status}`);
		spnHealth = spnHealthFrom(subs.map((s) => s.status), true);
		const ev = spnEvent(prev.spn_health as SpnHealth, spnHealth);
		if (ev) {
			await recordEvent(store.id, 'spn', ev, prev.spn_health, spnHealth, subs.filter((s) => s.status !== 'active').map((s) => `${s.type}: ${s.status}`).join('; ') || null);
			ctx.bump(`event_${ev}`);
		}
	}

	if (!ctx.cfg.spn.enabled) traceStep('Notifications', 'info', 'Not checked: SPN_ENABLED is off.');
	await recordChanges(store.id, [
		...changed('connection', 'SP-API connection', prev.spapi_health, t.health),
		...(ctx.cfg.spn.enabled ? changed('subscriptions', 'Notification subscriptions', prev.spn_health, spnHealth) : [])
	]);

	await sql`
		UPDATE store_amazon_health
		SET spapi_health = ${t.health}, spapi_checked_at = now(),
		    spapi_healthy_at = CASE WHEN ${t.health} = 'healthy' THEN now() ELSE spapi_healthy_at END,
		    spapi_failure_count = ${t.failureCount}, spapi_error_code = ${t.errorCode}, spapi_error = ${t.error},
		    spapi_authorization_expires_at = ${renewal.dueAt},
		    spn_health = ${spnHealth}, spn_checked_at = now()
		WHERE store_id = ${store.id}
	`;

	// Reflect a definitive loss on the store itself (drives the customer's "reconnect" UI).
	if (!canAffectCustomers(ctx.cfg)) return;
	if (t.health === 'lost') {
		await sql`UPDATE stores SET spapi_status = 'error', spapi_last_error = ${`Connection lost: ${t.error ?? t.errorCode ?? 'unknown'}`.slice(0, 1000)} WHERE id = ${store.id}`;
		if (store.spapiStatus !== 'error') await syncStoreAccessToSalesforce(store.id);
	} else if (t.health === 'healthy' && store.spapiStatus === 'error') {
		await sql`UPDATE stores SET spapi_status = 'connected', spapi_last_error = NULL WHERE id = ${store.id}`;
		await syncStoreAccessToSalesforce(store.id);
	}
}

/** Push health + unsynced events for these stores to Salesforce. */
export async function syncConnectionToSalesforce(ctx: JobContext, storeIds: string[]): Promise<void> {
	if (!canWriteSalesforce(ctx.cfg) || !ctx.cfg.syncSalesforce || storeIds.length === 0) return;
	const rows = await sql<
		{
			store_id: string; sfdc_store_id: string | null; sfdc_account_id: string | null; spapi_connected_at: Date | null;
			spapi_health: string; spapi_checked_at: Date | null; spapi_healthy_at: Date | null; spapi_error: string | null;
			spapi_authorization_expires_at: Date | null; spn_health: string; account_status: string | null; ahr_score: number | null;
			last_scan_at: Date | null; last_notification: Date | null;
		}[]
	>`
		SELECT h.store_id, s.sfdc_store_id, a.sfdc_account_id, s.spapi_connected_at, h.spapi_health, h.spapi_checked_at,
		       h.spapi_healthy_at, h.spapi_error, h.spapi_authorization_expires_at, h.spn_health, h.account_status,
		       h.ahr_score, h.last_scan_at,
		       (SELECT max(received_at) FROM spapi_notifications n WHERE n.store_id = h.store_id) AS last_notification
		FROM store_amazon_health h JOIN stores s ON s.id = h.store_id JOIN accounts a ON a.id = s.account_id
		WHERE h.store_id = ANY(${storeIds}::uuid[])
	`;
	for (const r of rows) {
		if (!r.sfdc_store_id) {
			ctx.bump('sf_skipped_unlinked_store');
			continue;
		}
		const subs = await sql<{ notification_type: string; status: string }[]>`
			SELECT notification_type, status FROM spapi_subscriptions WHERE store_id = ${r.store_id} ORDER BY notification_type
		`;
		const res = await syncStoreStatus(r.sfdc_store_id, {
			spapiHealth: r.spapi_health as SpapiHealth, spapiConnectedAt: r.spapi_connected_at, spapiCheckedAt: r.spapi_checked_at,
			spapiHealthyAt: r.spapi_healthy_at, spapiError: r.spapi_error, renewalDueAt: r.spapi_authorization_expires_at,
			spnHealth: r.spn_health as SpnHealth, spnSubscriptions: subs.map((x) => ({ type: x.notification_type, status: x.status })),
			spnLastNotificationAt: r.last_notification, accountStatus: r.account_status, ahrScore: r.ahr_score, lastScanAt: r.last_scan_at
		});
		await sql`UPDATE store_amazon_health SET sfdc_synced_at = CASE WHEN ${res.ok} THEN now() ELSE sfdc_synced_at END,
		          sfdc_sync_error = ${res.ok ? null : res.error.slice(0, 500)} WHERE store_id = ${r.store_id}`;
		ctx.bump(res.ok ? 'sf_store_synced' : 'sf_store_sync_failed');

		const events = await sql<
			{ id: string; channel: 'spapi' | 'spn'; event: ConnectionEventName; previous_status: string | null; new_status: string; detail: string | null; occurred_at: Date }[]
		>`
			SELECT id, channel, event, previous_status, new_status, detail, occurred_at FROM spapi_connection_events
			WHERE store_id = ${r.store_id} AND sfdc_synced_at IS NULL AND sfdc_attempts < 5 ORDER BY occurred_at
		`;
		for (const ev of events) {
			const up = await upsertConnectionEvent({
				id: ev.id, sfdcStoreId: r.sfdc_store_id, sfdcAccountId: r.sfdc_account_id, channel: ev.channel, event: ev.event,
				previousStatus: ev.previous_status, newStatus: ev.new_status, detail: ev.detail, occurredAt: ev.occurred_at
			});
			await sql`
				UPDATE spapi_connection_events
				SET sfdc_attempts = sfdc_attempts + 1,
				    sfdc_synced_at = CASE WHEN ${up.ok} THEN now() ELSE NULL END,
				    sfdc_record_id = ${up.ok ? up.id : null}, sfdc_sync_error = ${up.ok ? null : up.error.slice(0, 500)}
				WHERE id = ${ev.id}
			`;
			ctx.bump(up.ok ? 'sf_event_synced' : 'sf_event_sync_failed');
		}
	}
}

export async function connectionCheckJob(ctx: JobContext): Promise<JobBatchResult> {
	const stores = await nextStoreBatch(ctx.cfg, ctx.cursor);
	const processed: string[] = [];
	let attempted = 0;
	for (const store of stores) {
		if (ctx.timeLeft() <= 0) break;
		attempted++;
		try {
			await checkStore(ctx, store);
			processed.push(store.id);
		} catch (e) {
			if (e instanceof MonitorConfigError) throw e; // abort the run — never flag every store
			const d = describeError(e);
			ctx.bump('store_errors');
			await logError({ source: 'amazon_monitor.connection_check', operation: 'check_store', severity: 'warn', accountId: store.accountId, errorMessage: d.errorMessage, stack: d.stack, context: { storeId: store.id } });
		}
	}
	ctx.bump('stores_checked', processed.length);
	await syncConnectionToSalesforce(ctx, processed);
	return batchResult(stores, attempted, ctx.cfg.maxStoresPerRun, ctx.cursor);
}
