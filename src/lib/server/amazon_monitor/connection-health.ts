/**
 * Connection-health rules — PURE. The daily check feeds each store's probe
 * result through these functions; the DB/Salesforce side only records what
 * they decide.
 *
 * What "lost" means (verified 2026-11-20): there is NO Amazon notification
 * when a seller revokes or lets an authorization lapse. It shows up as
 *   - LWA token endpoint 400 { error: "invalid_grant" } on refresh, or
 *   - HTTP 403 on non-grantless SP-API calls.
 * Both are definitive → "lost" immediately. Throttling / 5xx / network are
 * transient → "degraded", and only "lost" after N consecutive failed days.
 * An `invalid_client` from LWA means OUR app credentials are wrong — that is a
 * global configuration error, so the run aborts instead of flagging every
 * store as lost (no mass false alarms).
 */

export type SpapiHealth = 'unknown' | 'healthy' | 'degraded' | 'lost' | 'not_connected';
export type SpnHealth = 'unknown' | 'disabled' | 'active' | 'partial' | 'missing';

export type ProbeOutcome =
	| { kind: 'ok' }
	| { kind: 'auth_revoked'; code: string; message: string }
	| { kind: 'access_denied'; code: string; message: string }
	| { kind: 'transient'; code: string; message: string }
	| { kind: 'config'; code: string; message: string };

/** Thrown by the probe to abort the whole run on a global configuration problem. */
export class MonitorConfigError extends Error {}

/** Shape-agnostic error classification (LWA errors and SpapiError both carry status + body/code). */
export function classifyProbeError(e: unknown): ProbeOutcome {
	const err = e as { status?: number; code?: string; message?: string; name?: string } | null;
	const message = (err?.message ?? String(e)).slice(0, 500);
	const status = typeof err?.status === 'number' ? err.status : null;
	const lower = message.toLowerCase();

	if (lower.includes('invalid_client') || lower.includes('missing sp-api env vars')) {
		return { kind: 'config', code: 'invalid_client', message };
	}
	if (lower.includes('invalid_grant') || lower.includes('unauthorized_client')) {
		return { kind: 'auth_revoked', code: 'invalid_grant', message };
	}
	if (status === 403 || status === 401) {
		return { kind: 'access_denied', code: err?.code ?? `http_${status}`, message };
	}
	if (status === 429 || (status !== null && status >= 500)) {
		return { kind: 'transient', code: `http_${status}`, message };
	}
	if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || /fetch failed|econn|etimedout|enotfound|socket/i.test(message)) {
		return { kind: 'transient', code: 'network', message };
	}
	// Unknown → treat as transient: never alarm on something we don't understand on day one.
	return { kind: 'transient', code: status ? `http_${status}` : 'unknown', message };
}

export type ConnectionEventName =
	| 'connected'
	| 'lost'
	| 'degraded'
	| 'restored'
	| 'expiring'
	| 'subscription_missing'
	| 'subscription_restored';

export interface HealthTransition {
	health: SpapiHealth;
	failureCount: number;
	errorCode: string | null;
	error: string | null;
	/** Set when Salesforce should hear about it. */
	event: ConnectionEventName | null;
}

export function nextSpapiHealth(
	prev: { health: SpapiHealth; failureCount: number },
	outcome: Exclude<ProbeOutcome, { kind: 'config' }>,
	lostAfterFailures: number
): HealthTransition {
	if (outcome.kind === 'ok') {
		const event: ConnectionEventName | null =
			prev.health === 'lost' || prev.health === 'degraded' ? 'restored' : prev.health === 'healthy' ? null : 'connected';
		return { health: 'healthy', failureCount: 0, errorCode: null, error: null, event };
	}
	const failureCount = prev.failureCount + 1;
	if (outcome.kind === 'auth_revoked' || outcome.kind === 'access_denied') {
		return { health: 'lost', failureCount, errorCode: outcome.code, error: outcome.message, event: prev.health === 'lost' ? null : 'lost' };
	}
	// transient
	if (failureCount >= lostAfterFailures) {
		return { health: 'lost', failureCount, errorCode: outcome.code, error: outcome.message, event: prev.health === 'lost' ? null : 'lost' };
	}
	return {
		health: 'degraded', failureCount, errorCode: outcome.code, error: outcome.message,
		event: prev.health === 'degraded' || prev.health === 'lost' ? null : 'degraded'
	};
}

export function spnHealthFrom(statuses: ('active' | 'missing' | 'error')[], enabled: boolean): SpnHealth {
	if (!enabled) return 'disabled';
	if (statuses.length === 0) return 'unknown';
	const active = statuses.filter((s) => s === 'active').length;
	if (active === statuses.length) return 'active';
	return active === 0 ? 'missing' : 'partial';
}

export function spnEvent(prev: SpnHealth, next: SpnHealth): ConnectionEventName | null {
	if (prev === next || next === 'unknown' || next === 'disabled') return null;
	if (next === 'active') return prev === 'unknown' ? 'connected' : 'subscription_restored';
	return prev === 'missing' || prev === 'partial' ? null : 'subscription_missing';
}

/**
 * Renewal reminder. The docs conflict (strict "reauthorize every 365 days" vs
 * FAQ "only deactivated if not renewed AND unused for 365 days"); the daily
 * check itself keeps the authorization in use, so this is a reminder, not an
 * outage. Returns the due date and whether to emit an 'expiring' event now
 * (at most once per 7 days inside the warning window).
 */
export function authorizationRenewal(args: {
	connectedAt: Date | null;
	ttlDays: number;
	warnDays: number;
	now: Date;
	lastWarnedAt: Date | null;
}): { dueAt: Date | null; warn: boolean } {
	if (!args.connectedAt || args.ttlDays <= 0) return { dueAt: null, warn: false };
	const dueAt = new Date(args.connectedAt.getTime() + args.ttlDays * 86_400_000);
	const inWindow = dueAt.getTime() - args.now.getTime() <= args.warnDays * 86_400_000;
	const recentlyWarned = args.lastWarnedAt !== null && args.now.getTime() - args.lastWarnedAt.getTime() < 7 * 86_400_000;
	return { dueAt, warn: inWindow && !recentlyWarned };
}

/** Salesforce picklist labels. */
export const SF_SPAPI_STATUS_LABEL: Record<SpapiHealth, string> = {
	unknown: 'Unknown', healthy: 'Connected', degraded: 'Degraded', lost: 'Lost', not_connected: 'Not Connected'
};
export const SF_SPN_STATUS_LABEL: Record<SpnHealth, string> = {
	unknown: 'Unknown', disabled: 'Disabled', active: 'Active', partial: 'Partial', missing: 'Missing'
};
export const SF_EVENT_LABEL: Record<ConnectionEventName, string> = {
	connected: 'Connected', lost: 'Lost', degraded: 'Degraded', restored: 'Restored', expiring: 'Expiring',
	subscription_missing: 'Subscription Missing', subscription_restored: 'Subscription Restored'
};
