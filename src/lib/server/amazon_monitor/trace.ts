/**
 * What a monitor run did, step by step, for the admin panel. A run opens a
 * recording; the Amazon client and the jobs add to it. Outside a recording the
 * calls do nothing. Never pass tokens or secrets in.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { redactString } from '../admin/redact';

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

export function traceCall(call: Omit<ApiCall, 'at'>): void {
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
