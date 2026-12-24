/**
 * What a monitor run did, step by step, for the admin panel. A run opens a
 * recording; the Amazon client and the jobs add to it. Outside a recording the
 * calls do nothing. Never pass tokens or secrets in.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { redactString } from '../admin/redact';
import { sql } from '../db';

export type StepStatus = 'ok' | 'info' | 'warn' | 'error';

export interface TraceStep {
	at: string;
	step: string;
	status: StepStatus;
	message: string;
}

export interface ApiCall {
	at: string;
	operation: string;
	method: string;
	path: string;
	/** HTTP status; null when unknown or no response arrived. */
	status: number | null;
	ms: number;
	error: string | null;
}

export interface Recording {
	steps: TraceStep[];
	calls: ApiCall[];
}

const LIMIT = 300;
const current = new AsyncLocalStorage<Recording>();

export function record<T>(recording: Recording, work: () => Promise<T>): Promise<T> {
	return current.run(recording, work);
}

export function traceStep(step: string, status: StepStatus, message: string): void {
	const r = current.getStore();
	if (r && r.steps.length < LIMIT) r.steps.push({ at: new Date().toISOString(), step, status, message: redactString(message).slice(0, 600) });
}

export type StatusClass = '2xx' | '4xx' | '429' | 'auth' | '5xx' | 'network';
export function statusClass(status: number | null): StatusClass {
	if (status === null) return 'network';
	if (status === 429) return '429';
	if (status === 401 || status === 403) return 'auth';
	if (status >= 500) return '5xx';
	if (status >= 400) return '4xx';
	return '2xx';
}

// Calls are counted per hour, operation and outcome, and saved when a run ends (flushApiUsage).
const usage = new Map<string, { hour: string; operation: string; cls: StatusClass; calls: number; ms: number; max: number }>();

function countCall(operation: string, status: number | null, ms: number): void {
	const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString();
	const cls = statusClass(status);
	const key = `${hour}|${operation}|${cls}`;
	const u = usage.get(key) ?? { hour, operation, cls, calls: 0, ms: 0, max: 0 };
	u.calls++;
	u.ms += ms;
	u.max = Math.max(u.max, ms);
	usage.set(key, u);
}

/** What is waiting to be saved (for tests). */
export function pendingApiUsage(): number {
	return usage.size;
}

/** Saves the counted calls. Best-effort: on a failure they stay counted for the next run. */
export async function flushApiUsage(): Promise<void> {
	if (usage.size === 0) return;
	const batch = [...usage.entries()];
	for (const [key] of batch) usage.delete(key);
	try {
		for (const [, u] of batch) {
			await sql`
				INSERT INTO spapi_api_usage (hour, operation, status_class, calls, total_ms, max_ms)
				VALUES (${u.hour}, ${u.operation.slice(0, 80)}, ${u.cls}, ${u.calls}, ${u.ms}, ${u.max})
				ON CONFLICT (hour, operation, status_class) DO UPDATE
				SET calls = spapi_api_usage.calls + EXCLUDED.calls, total_ms = spapi_api_usage.total_ms + EXCLUDED.total_ms,
				    max_ms = GREATEST(spapi_api_usage.max_ms, EXCLUDED.max_ms)`;
		}
	} catch {
		for (const [key, u] of batch) {
			const cur = usage.get(key);
			usage.set(key, cur ? { ...cur, calls: cur.calls + u.calls, ms: cur.ms + u.ms, max: Math.max(cur.max, u.max) } : u);
		}
	}
}

export function traceCall(call: Omit<ApiCall, 'at'>): void {
	countCall(call.operation, call.status, call.ms);
	const r = current.getStore();
	if (r && r.calls.length < LIMIT) r.calls.push({ ...call, at: new Date().toISOString(), error: call.error ? redactString(call.error).slice(0, 600) : null });
}

/** Times a call that does not go through spapiRequest (LWA token, Sellers API). */
export async function timed<T>(operation: string, method: string, path: string, work: () => Promise<T>): Promise<T> {
	const started = Date.now();
	try {
		const out = await work();
		traceCall({ operation, method, path, status: 200, ms: Date.now() - started, error: null });
		return out;
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		const status = (e as { status?: number } | null)?.status ?? (Number(/\((\d{3})\)/.exec(message)?.[1]) || null);
		traceCall({ operation, method, path, status, ms: Date.now() - started, error: message });
		throw e;
	}
}
