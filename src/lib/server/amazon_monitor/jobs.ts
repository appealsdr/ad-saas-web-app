/**
 * Scheduled-job plumbing: lease locks, run history, time budgets.
 *
 * App Runner caps a request at 120s and throttles CPU outside requests, so a
 * job never runs "in the background". Instead each POST /api/jobs/<job> call
 * processes one bounded batch (≤ runBudgetMs, ≤ maxStoresPerRun stores) and
 * returns { done, nextCursor }; the scheduler-side driver
 * (scripts/jobs/driver.mjs) loops until done. Every call:
 *   1. refuses unless SPAPI_MONITOR_ENABLED
 *   2. takes a lease on the job name (a second scheduler fire or a second
 *      App Runner instance gets "skipped", never a parallel run)
 *   3. records a job_runs row with stats and the dry-run flag
 */
import { randomUUID } from 'node:crypto';
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import { getMonitorConfig, validateMonitorConfig, type MonitorConfig } from './config';
import { MonitorConfigError } from './connection-health';
import { flushApiUsage } from './trace';

export type JobName = 'spapi-connection-check' | 'spapi-issue-scan' | 'spn-drain';
export const JOB_NAMES: readonly JobName[] = ['spapi-connection-check', 'spapi-issue-scan', 'spn-drain'];

export interface JobContext {
	cfg: MonitorConfig;
	cursor: string | null;
	/** Who triggered this run, for the issue history: 'scan' (default), 'manual' or 'notification'. */
	actor?: string;
	/** job_runs.id of this run, kept in each history event's source reference. */
	runId?: string | null;
	/** ms left before the batch must stop starting new work. */
	timeLeft: () => number;
	stats: Record<string, number | string | string[]>;
	bump: (key: string, by?: number) => void;
	note: (key: string, value: string) => void;
}

export interface JobBatchResult {
	done: boolean;
	nextCursor: string | null;
}

export interface JobResponse {
	job: JobName;
	status: 'succeeded' | 'failed' | 'skipped';
	reason?: string;
	runId: string | null;
	dryRun: boolean;
	done: boolean;
	nextCursor: string | null;
	stats: JobContext['stats'];
	problems: string[];
}

export async function acquireLease(job: string, ttlMs: number): Promise<string | null> {
	const holder = randomUUID();
	const rows = await sql<{ holder: string }[]>`
		INSERT INTO job_locks (job, holder, locked_until, acquired_at)
		VALUES (${job}, ${holder}, now() + ${`${Math.ceil(ttlMs / 1000)} seconds`}::interval, now())
		ON CONFLICT (job) DO UPDATE
		  SET holder = EXCLUDED.holder, locked_until = EXCLUDED.locked_until, acquired_at = now()
		  WHERE job_locks.locked_until < now()
		RETURNING holder
	`;
	return rows[0]?.holder === holder ? holder : null;
}

export async function releaseLease(job: string, holder: string): Promise<void> {
	await sql`UPDATE job_locks SET locked_until = now() WHERE job = ${job} AND holder = ${holder}`;
}

export async function runJob(
	job: JobName,
	handler: (ctx: JobContext) => Promise<JobBatchResult>,
	opts: { cursor: string | null }
): Promise<JobResponse> {
	const cfg = getMonitorConfig();
	const problems = validateMonitorConfig(cfg);
	const base = { job, runId: null, dryRun: cfg.dryRun, done: true, nextCursor: null, stats: {}, problems };

	if (!cfg.enabled) return { ...base, status: 'skipped', reason: 'SPAPI_MONITOR_ENABLED is off' };

	// Lease outlives the budget so a slow last store can't let a second run start.
	const holder = await acquireLease(job, cfg.runBudgetMs + 60_000);
	if (!holder) return { ...base, status: 'skipped', reason: 'another run holds the lease' };

	const [run] = await sql<{ id: string }[]>`
		INSERT INTO job_runs (job, dry_run, cursor_in) VALUES (${job}, ${cfg.dryRun}, ${opts.cursor}) RETURNING id
	`;
	const deadline = Date.now() + cfg.runBudgetMs;
	const stats: JobContext['stats'] = {};
	const ctx: JobContext = {
		cfg,
		cursor: opts.cursor,
		actor: 'scan',
		runId: run.id,
		timeLeft: () => deadline - Date.now(),
		stats,
		bump: (key, by = 1) => {
			stats[key] = (typeof stats[key] === 'number' ? (stats[key] as number) : 0) + by;
		},
		note: (key, value) => {
			const cur = stats[key];
			const list = Array.isArray(cur) ? cur : [];
			if (list.length < 25) list.push(value.slice(0, 200));
			stats[key] = list;
		}
	};

	try {
		const result = await handler(ctx);
		await sql`
			UPDATE job_runs SET status = 'succeeded', finished_at = now(), cursor_out = ${result.nextCursor},
			       stats = ${sql.json({ ...stats, problems } as Parameters<typeof sql.json>[0])}
			WHERE id = ${run.id}
		`;
		return { ...base, status: 'succeeded', runId: run.id, done: result.done, nextCursor: result.nextCursor, stats };
	} catch (e) {
		const d = describeError(e);
		const reason = e instanceof MonitorConfigError ? `configuration error: ${d.errorMessage}` : d.errorMessage;
		await logError({ source: 'amazon_monitor.jobs', operation: job, errorMessage: d.errorMessage, stack: d.stack, context: { runId: run.id, cursor: opts.cursor } });
		await sql`
			UPDATE job_runs SET status = 'failed', finished_at = now(), error = ${reason.slice(0, 1000)},
			       stats = ${sql.json({ ...stats, problems } as Parameters<typeof sql.json>[0])}
			WHERE id = ${run.id}
		`;
		// done=true: a failing batch must not make the driver hammer the same cursor.
		return { ...base, status: 'failed', reason, runId: run.id, done: true, nextCursor: null, stats };
	} finally {
		await releaseLease(job, holder).catch(() => {});
		await flushApiUsage();
	}
}

// ─── Store selection shared by the store-iterating jobs ──────────────────

export interface MonitoredStore {
	id: string;
	name: string;
	accountId: string;
	sfdcStoreId: string | null;
	sfdcAccountId: string | null;
	sfdcContactId: string | null;
	sellerId: string | null;
	marketplaces: string | null;
	spapiStatus: string;
	spapiConnectedAt: Date | null;
	refreshToken: string;
}

/** Next batch of stores that hold an SP-API grant, keyset-paginated by id. */
export async function nextStoreBatch(cfg: MonitorConfig, cursor: string | null): Promise<MonitoredStore[]> {
	const rows = await sql<
		{
			id: string; name: string; account_id: string; sfdc_store_id: string | null; sfdc_account_id: string | null;
			sfdc_contact_id: string | null; seller_id: string | null; marketplaces: string | null; spapi_status: string;
			spapi_connected_at: Date | null; spapi_refresh_token: string;
		}[]
	>`
		SELECT s.id, s.name, s.account_id, s.sfdc_store_id, a.sfdc_account_id, ac.sfdc_contact_id,
		       COALESCE(s.spapi_connected_seller_id, s.seller_id) AS seller_id, s.marketplaces,
		       s.spapi_status, s.spapi_connected_at, s.spapi_refresh_token
		FROM stores s
		JOIN accounts a ON a.id = s.account_id
		LEFT JOIN account_contacts ac ON ac.id = s.point_of_contact_id AND ac.account_id = s.account_id
		WHERE s.spapi_refresh_token IS NOT NULL
		  AND s.spapi_status IN ('connected', 'error')
		  ${cursor ? sql`AND s.id > ${cursor}::uuid` : sql``}
		  ${cfg.storeAllowlist ? sql`AND s.id = ANY(${cfg.storeAllowlist}::uuid[])` : sql``}
		ORDER BY s.id
		LIMIT ${cfg.maxStoresPerRun}
	`;
	return rows.map((r) => ({
		id: r.id, name: r.name, accountId: r.account_id, sfdcStoreId: r.sfdc_store_id, sfdcAccountId: r.sfdc_account_id,
		sfdcContactId: r.sfdc_contact_id, sellerId: r.seller_id, marketplaces: r.marketplaces, spapiStatus: r.spapi_status,
		spapiConnectedAt: r.spapi_connected_at, refreshToken: r.spapi_refresh_token
	}));
}

/** Insert the per-store health row if missing; returns the current row. */
export async function ensureHealthRow(storeId: string) {
	await sql`INSERT INTO store_amazon_health (store_id) VALUES (${storeId}) ON CONFLICT (store_id) DO NOTHING`;
	const [row] = await sql<
		{
			spapi_health: string; spapi_failure_count: number; spapi_checked_at: Date | null; spn_health: string;
			account_status: string | null; ahr_score: number | null; cursors: Record<string, string>;
		}[]
	>`SELECT spapi_health, spapi_failure_count, spapi_checked_at, spn_health, account_status, ahr_score, cursors
	  FROM store_amazon_health WHERE store_id = ${storeId}`;
	return row;
}

/**
 * Cursor bookkeeping for keyset batches: done only when the whole batch was
 * attempted AND it was the last page; otherwise resume after the last store
 * attempted (or stay put if none were).
 */
export function batchResult(stores: { id: string }[], attempted: number, pageSize: number, cursor: string | null): JobBatchResult {
	if (attempted === 0) return stores.length === 0 ? { done: true, nextCursor: null } : { done: false, nextCursor: cursor };
	const lastAttempted = stores[attempted - 1].id;
	const done = attempted === stores.length && stores.length < pageSize;
	return { done, nextCursor: done ? null : lastAttempted };
}
