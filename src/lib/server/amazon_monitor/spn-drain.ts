/**
 * Job: spn-drain (every 5 minutes).
 *
 * App Runner cannot receive pushes, so the app PULLS the SPN queue:
 *   1. ReceiveMessage in batches of 10 (long-poll 1s) until the budget is spent.
 *   2. Parse the envelope (direct SQS or EventBridge-forwarded), resolve the
 *      store (subscriptionId → spapi_subscriptions, else sellerId → stores),
 *      INSERT into spapi_notifications ON CONFLICT DO NOTHING (Amazon
 *      redelivers — NotificationId is the idempotency key).
 *   3. Delete the message ONLY after the row is committed. If the insert
 *      fails the message reappears after the visibility timeout; after
 *      maxReceiveCount the queue's redrive policy moves it to the DLQ (alarm).
 *   4. An ACCOUNT_STATUS_CHANGED to AT_RISK / DEACTIVATED triggers an
 *      immediate scan of that store, so the case can open within minutes.
 * Unparseable messages are left undeleted → they reach the DLQ for a human.
 */
import { DeleteMessageBatchCommand, ReceiveMessageCommand, SQSClient, type Message } from '@aws-sdk/client-sqs';
import { env } from '$env/dynamic/private';
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import type { JobBatchResult, JobContext } from './jobs';
import { parseNotificationMessage, readAccountStatusChange, type ParsedNotification } from './spn-types';
import { scanStoresNow } from './issue-scan';

let client: SQSClient | null = null;
let clientRegion: string | null = null;

function sqs(region: string): SQSClient {
	if (client && clientRegion === region) return client;
	const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
	client = new SQSClient({
		region,
		// Same rule as storage/s3.ts: explicit keys only when both are set, else the default chain (App Runner instance role).
		...(accessKeyId && secretAccessKey
			? { credentials: { accessKeyId, secretAccessKey, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) } }
			: {})
	});
	clientRegion = region;
	return client;
}

async function resolveStore(n: ParsedNotification): Promise<string | null> {
	if (n.subscriptionId) {
		const [row] = await sql<{ store_id: string }[]>`SELECT store_id FROM spapi_subscriptions WHERE subscription_id = ${n.subscriptionId} LIMIT 1`;
		if (row) return row.store_id;
	}
	if (n.sellerId) {
		const [row] = await sql<{ id: string }[]>`
			SELECT id FROM stores WHERE spapi_connected_seller_id = ${n.sellerId} OR seller_id = ${n.sellerId}
			ORDER BY (spapi_status = 'connected') DESC, spapi_connected_at DESC NULLS LAST LIMIT 1
		`;
		if (row) return row.id;
	}
	return null;
}

/** Store one message. Returns the store id when it is an urgent account-status change. */
async function storeMessage(ctx: JobContext, m: Message): Promise<{ ok: boolean; urgentStoreId: string | null }> {
	const parsed = m.Body ? parseNotificationMessage(m.Body) : null;
	if (!parsed) {
		ctx.bump('spn_unparseable');
		return { ok: false, urgentStoreId: null };
	}
	const storeId = await resolveStore(parsed);
	if (!storeId) ctx.bump('spn_unmatched_store');
	const inserted = await sql<{ notification_id: string }[]>`
		INSERT INTO spapi_notifications (notification_id, notification_type, seller_id, store_id, event_time, payload)
		VALUES (${parsed.notificationId}, ${parsed.notificationType}, ${parsed.sellerId}, ${storeId},
		        ${parsed.eventTime ? new Date(parsed.eventTime) : null}, ${sql.json(parsed.payload as Parameters<typeof sql.json>[0])})
		ON CONFLICT (notification_id) DO NOTHING
		RETURNING notification_id
	`;
	ctx.bump(inserted.length ? `spn_${parsed.notificationType}` : 'spn_duplicates');
	if (!inserted.length || !storeId || parsed.notificationType !== 'ACCOUNT_STATUS_CHANGED') return { ok: true, urgentStoreId: null };
	const change = readAccountStatusChange(parsed.payload);
	if (change) {
		await sql`
			INSERT INTO store_amazon_health (store_id, account_status, account_status_at)
			VALUES (${storeId}, ${change.current}, ${parsed.eventTime ? new Date(parsed.eventTime) : new Date()})
			ON CONFLICT (store_id) DO UPDATE SET account_status = EXCLUDED.account_status, account_status_at = EXCLUDED.account_status_at
		`;
	}
	return { ok: true, urgentStoreId: change && change.current !== 'NORMAL' ? storeId : null };
}

export async function spnDrainJob(ctx: JobContext): Promise<JobBatchResult> {
	const spn = ctx.cfg.spn;
	if (!spn.enabled || !spn.queueUrl) {
		ctx.note('skipped', 'SPN_ENABLED is off or SPN_SQS_QUEUE_URL is not set');
		return { done: true, nextCursor: null };
	}
	const client = sqs(spn.awsRegion);
	const urgent = new Set<string>();
	// Leave ~40% of the budget for the urgent scans.
	while (ctx.timeLeft() > ctx.cfg.runBudgetMs * 0.4) {
		const res = await client.send(
			new ReceiveMessageCommand({ QueueUrl: spn.queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 1, VisibilityTimeout: 120 })
		);
		const messages = res.Messages ?? [];
		if (messages.length === 0) break;
		const done: { Id: string; ReceiptHandle: string }[] = [];
		for (const m of messages) {
			try {
				const r = await storeMessage(ctx, m);
				if (r.ok && m.ReceiptHandle && m.MessageId) done.push({ Id: m.MessageId, ReceiptHandle: m.ReceiptHandle });
				if (r.urgentStoreId) urgent.add(r.urgentStoreId);
			} catch (e) {
				ctx.bump('spn_store_errors');
				await logError({ source: 'amazon_monitor.spn_drain', operation: 'store_message', severity: 'warn', errorMessage: describeError(e).errorMessage, context: { messageId: m.MessageId } });
			}
		}
		if (done.length) {
			const del = await client.send(new DeleteMessageBatchCommand({ QueueUrl: spn.queueUrl, Entries: done }));
			if (del.Failed?.length) ctx.bump('spn_delete_failed', del.Failed.length); // redelivered later → deduped by NotificationId
		}
		ctx.bump('spn_received', messages.length);
	}
	if (urgent.size) {
		ctx.bump('urgent_store_scans', urgent.size);
		await scanStoresNow(ctx, [...urgent]);
	}
	return { done: true, nextCursor: null };
}
