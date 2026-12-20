/**
 * "Run check now" in the admin panel: the connection check and the issue scan
 * for ONE store, observe only (manualCheckConfig), with every step and Amazon
 * call recorded on the job_runs row.
 */
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import { getMonitorConfig, manualCheckConfig } from './config';
import { checkStore } from './connection-check';
import { MonitorConfigError } from './connection-health';
import { scanStore } from './issue-scan';
import { acquireLease, nextStoreBatch, releaseLease, type JobContext } from './jobs';
import { flushApiUsage, record, traceStep, type Recording } from './trace';

const BUDGET_MS = 60_000;

export type ManualResult = { ok: true; runId: string; status: 'succeeded' | 'failed' } | { ok: false; error: string };

export async function runManualCheck(args: { accountId: string; storeId: string; requestedBy: string }): Promise<ManualResult> {
	// The store must belong to the account the admin is looking at.
	const [owned] = await sql<{ id: string }[]>`SELECT id FROM stores WHERE id = ${args.storeId} AND account_id = ${args.accountId}`;
	if (!owned) return { ok: false, error: 'That store is not part of this account.' };
	const cfg = manualCheckConfig(getMonitorConfig(), args.storeId);
	const [store] = await nextStoreBatch(cfg, null);
	if (!store) return { ok: false, error: 'This store has no Amazon (SP-API) connection to check.' };

	const lease = `manual-check:${store.id}`;
	const holder = await acquireLease(lease, BUDGET_MS + 60_000);
	if (!holder) return { ok: false, error: 'A check for this store is already running.' };
	try {
		const [run] = await sql<{ id: string }[]>`
			INSERT INTO job_runs (job, dry_run, store_id, requested_by) VALUES ('manual-check', true, ${store.id}, ${args.requestedBy}) RETURNING id
		`;
		const deadline = Date.now() + BUDGET_MS;
		const stats: JobContext['stats'] = {};
		const ctx: JobContext = {
			cfg,
			cursor: null,
			actor: `admin:${args.requestedBy}`,
			runId: run.id,
			timeLeft: () => deadline - Date.now(),
			stats,
			bump: (key, by = 1) => void (stats[key] = (typeof stats[key] === 'number' ? (stats[key] as number) : 0) + by),
			note: (key, value) => {
				const list = Array.isArray(stats[key]) ? (stats[key] as string[]) : [];
				if (list.length < 25) list.push(value.slice(0, 200));
				stats[key] = list;
			}
		};
		const recording: Recording = { steps: [], calls: [] };
		const failure = await record(recording, async (): Promise<string | null> => {
			traceStep('Start', 'info', `Checking "${store.name}". Observe only: nothing customers can see is changed.`);
			try {
				await checkStore(ctx, store);
				await scanStore(ctx, store, []);
				traceStep('Done', 'ok', 'Check finished.');
				return null;
			} catch (e) {
				const d = describeError(e);
				const reason = e instanceof MonitorConfigError ? `Configuration problem: ${d.errorMessage}` : d.errorMessage;
				traceStep('Stopped', 'error', reason);
				await logError({ source: 'amazon_monitor.manual', operation: 'manual_check', severity: 'warn', accountId: args.accountId, errorMessage: d.errorMessage, stack: d.stack, context: { storeId: store.id, runId: run.id } });
				return reason;
			}
		});
		const status = failure ? 'failed' : 'succeeded';
		await sql`
			UPDATE job_runs SET status = ${status}, finished_at = now(), error = ${failure?.slice(0, 1000) ?? null},
			       stats = ${sql.json(stats as Parameters<typeof sql.json>[0])}, trace = ${sql.json(recording as unknown as Parameters<typeof sql.json>[0])}
			WHERE id = ${run.id}
		`;
		return { ok: true, runId: run.id, status };
	} finally {
		await releaseLease(lease, holder).catch(() => {});
		await flushApiUsage();
	}
}
