/**
 * Amazon account monitor — entry points.
 *
 *   runMonitorJob(name, cursor)  — called by POST /api/jobs/<name> (scheduler)
 *   onStoreConnected(storeId)    — called by the SP-API OAuth callback (best-effort)
 *
 * See docs/spapi-investigation.md for the full design.
 */
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import { monitorAccessToken } from './tokens';
import { canAffectCustomers, canWriteSalesforce, getMonitorConfig, spnDestinationFor } from './config';
import { nextSpapiHealth, type SpapiHealth } from './connection-health';
import { connectionCheckJob, syncConnectionToSalesforce } from './connection-check';
import { issueScanJob } from './issue-scan';
import { spnDrainJob } from './spn-drain';
import { ensureHealthRow, runJob, type JobContext, type JobName, type JobResponse } from './jobs';
import { createSubscription, getSubscription } from './spapi-client';
import { SPN_TYPES } from './spn-types';

export { JOB_NAMES, type JobName, type JobResponse } from './jobs';

const HANDLERS: Record<JobName, (ctx: JobContext) => ReturnType<typeof connectionCheckJob>> = {
	'spapi-connection-check': connectionCheckJob,
	'spapi-issue-scan': issueScanJob,
	'spn-drain': spnDrainJob
};

export function runMonitorJob(name: JobName, cursor: string | null): Promise<JobResponse> {
	return runJob(name, HANDLERS[name], { cursor });
}

const HOOK_TIMEOUT_MS = 8_000;

/**
 * Does nothing in admin-only mode, so the seller's sign-in is never slowed down;
 * the scheduled or manual check picks the store up instead.
 *
 * Right after a seller (re)connects: mark the connection healthy, record the
 * event, subscribe SPN types, and tell Salesforce — so Salesforce learns about
 * the connection immediately instead of at the next daily check. Never throws
 * and never delays the OAuth redirect by more than HOOK_TIMEOUT_MS.
 */
export async function onStoreConnected(storeId: string): Promise<void> {
	const cfg = getMonitorConfig();
	if (!canAffectCustomers(cfg)) return;
	const work = (async () => {
		const prev = await ensureHealthRow(storeId);
		const t = nextSpapiHealth({ health: prev.spapi_health as SpapiHealth, failureCount: prev.spapi_failure_count }, { kind: 'ok' }, cfg.lostAfterFailures);
		await sql`
			UPDATE store_amazon_health SET spapi_health = 'healthy', spapi_checked_at = now(), spapi_healthy_at = now(),
			       spapi_failure_count = 0, spapi_error = NULL, spapi_error_code = NULL WHERE store_id = ${storeId}
		`;
		if (t.event) {
			await sql`INSERT INTO spapi_connection_events (store_id, channel, event, previous_status, new_status, detail)
			          VALUES (${storeId}, 'spapi', ${t.event}, ${prev.spapi_health}, 'healthy', 'Seller completed Amazon consent')`;
		}
		if (cfg.spn.enabled && !cfg.dryRun) {
			const token = await monitorAccessToken(storeId);
			for (const type of token ? cfg.spn.notificationTypes : []) {
				const def = SPN_TYPES[type];
				const destinationId = spnDestinationFor(cfg.spn, type);
				if (!def || !destinationId) continue;
				const existing = await getSubscription(token!, type);
				const sub = existing ?? (await createSubscription(token!, type, { payloadVersion: def.payloadVersion, destinationId }));
				await sql`
					INSERT INTO spapi_subscriptions (store_id, notification_type, subscription_id, destination_id, status, last_verified_at)
					VALUES (${storeId}, ${type}, ${sub.subscriptionId}, ${sub.destinationId}, ${sub.destinationId === destinationId ? 'active' : 'missing'}, now())
					ON CONFLICT (store_id, notification_type) DO UPDATE SET subscription_id = EXCLUDED.subscription_id,
					  destination_id = EXCLUDED.destination_id, status = EXCLUDED.status, last_verified_at = now(), last_error = NULL
				`;
			}
		}
		if (canWriteSalesforce(cfg) && cfg.syncSalesforce) {
			const stats: JobContext['stats'] = {};
			await syncConnectionToSalesforce(
				{ cfg, cursor: null, timeLeft: () => HOOK_TIMEOUT_MS, stats, bump: () => {}, note: () => {} },
				[storeId]
			);
		}
	})();
	try {
		await Promise.race([work, new Promise((resolve) => setTimeout(resolve, HOOK_TIMEOUT_MS))]);
	} catch (e) {
		const d = describeError(e);
		await logError({ source: 'amazon_monitor.lifecycle', operation: 'on_store_connected', severity: 'warn', errorMessage: d.errorMessage, stack: d.stack, context: { storeId } });
	}
	// If the race timed out, `work` keeps running; make sure a late failure is still logged, not unhandled.
	work.catch((e) => logError({ source: 'amazon_monitor.lifecycle', operation: 'on_store_connected_late', severity: 'warn', errorMessage: describeError(e).errorMessage, context: { storeId } }));
}
