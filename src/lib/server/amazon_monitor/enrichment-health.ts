/**
 * Detail for account-level Account Health issues (at risk, deactivated,
 * FBA/FBM suspension): how the account got here. Built only from what the
 * monitor already stored (saved Account Health reports and status-change
 * notifications), so it costs no Amazon calls and needs no extra role.
 *
 * It answers: when did the status change, what did the score and every
 * metric look like then and now, and which metrics Amazon rates as bad.
 * Pure; the loading is in enrich-run.ts.
 */
import { createHash } from 'node:crypto';
import { POLICY_LABELS, type MarketplacePerformance, type PerformanceSnapshot, type RateMetric } from './performance';

export const HEALTH_ISSUE_TYPES: ReadonlySet<string> = new Set(['ACCOUNT_AT_RISK', 'SUSPENDED_ACCOUNT', 'FBA_ACCOUNT_SUSPENSION', 'FBM_ACCOUNT_SUSPENSION']);

export interface HealthPoint { at: string; status: string | null; ahr: number | null; ahrStatus: string | null }
export interface BadMetric { metric: string; rate: number | null; target: number | null; condition: string | null; count: number | null; denominator: number | null }
export interface StatusChange { at: string; previous: string | null; current: string }

export interface HealthEnrichment {
	kind: 'account_health';
	forKey: string;
	enrichedAt: string;
	dataHash: string;
	marketplace: string;
	reportsUsed: number;
	latestReportAt: string | null;
	history: HealthPoint[];
	statusChanges: StatusChange[];
	badMetrics: BadMetric[];
	/** Report-to-report movement of the score, newest report against the oldest kept. */
	ahrChange: { from: number; to: number; days: number } | null;
	unavailable: never[];
	lines: string[];
}

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(2)}%`);
const day = (iso: string) => iso.slice(0, 10);
const worstAhr = (mp: MarketplacePerformance[]): number | null => {
	const s = mp.map((m) => m.ahrScore).filter((n): n is number => n !== null);
	return s.length ? Math.min(...s) : null;
};
const accountStatus = (mp: MarketplacePerformance[]): string | null => {
	const rank: Record<string, number> = { NORMAL: 0, AT_RISK: 1, DEACTIVATED: 2 };
	const all = mp.map((m) => m.accountStatus).filter((s): s is NonNullable<typeof s> => !!s);
	return all.sort((a, b) => rank[b] - rank[a])[0] ?? null;
};

function rateBad(label: string, m: RateMetric | null): BadMetric[] {
	if (!m || m.status !== 'BAD') return [];
	return [{ metric: label, rate: m.rate, target: m.target, condition: m.targetCondition, count: m.numerator, denominator: m.denominator }];
}

export function badMetricsOf(mp: MarketplacePerformance[]): BadMetric[] {
	const out: BadMetric[] = [];
	for (const m of mp) {
		for (const o of m.odr) out.push(...rateBad(`Order defect rate (${o.channel})`, o));
		out.push(...rateBad('Late shipment rate', m.lsr), ...rateBad('Pre-fulfillment cancel rate', m.pfcr), ...rateBad('Valid tracking rate', m.vtr), ...rateBad('On-time delivery rate', m.otdr));
		for (const [cat, p] of Object.entries(m.policy)) {
			if (p.status === 'BAD') out.push({ metric: POLICY_LABELS[cat] ?? cat, rate: null, target: null, condition: null, count: p.count, denominator: null });
		}
	}
	return out;
}

export function renderHealthLines(e: Pick<HealthEnrichment, 'history' | 'statusChanges' | 'badMetrics' | 'ahrChange' | 'reportsUsed' | 'latestReportAt'>): string[] {
	const lines: string[] = [];
	const latest = e.history[0];
	if (latest) lines.push(`• Latest Account Health report ${day(latest.at)}: status ${latest.status ?? 'unknown'}, rating ${latest.ahr ?? 'n/a'}${latest.ahrStatus ? ` (${latest.ahrStatus})` : ''}.`);
	else lines.push('• No Account Health report is saved for this store yet.');
	if (e.ahrChange) lines.push(`• Rating moved ${e.ahrChange.from} → ${e.ahrChange.to} over ${e.ahrChange.days} day(s).`);
	if (e.statusChanges.length) {
		lines.push('• Status changes:');
		for (const c of e.statusChanges.slice(0, 8)) lines.push(`    ${day(c.at)}  ${c.previous ?? 'unknown'} → ${c.current}`);
	}
	if (e.badMetrics.length) {
		lines.push('• Metrics Amazon rates as bad:');
		for (const b of e.badMetrics.slice(0, 10)) {
			const tgt = b.target !== null ? ` (target ${b.condition === 'GREATER_THAN' ? 'above' : 'below'} ${pct(b.target)})` : '';
			lines.push(`    ${b.metric}: ${b.rate !== null ? pct(b.rate) : `${b.count ?? 'n/a'} defect(s)`}${tgt}${b.rate !== null && b.count !== null && b.denominator !== null ? `, ${b.count} of ${b.denominator}` : ''}`);
		}
	} else if (latest) lines.push('• No metric is rated bad in the latest report.');
	if (e.history.length > 1) {
		lines.push(`• Score by report (${e.reportsUsed} saved):`);
		for (const h of e.history.slice(0, 8)) lines.push(`    ${day(h.at)}  ${h.status ?? 'unknown'}  rating ${h.ahr ?? 'n/a'}`);
	}
	return lines;
}

export function buildHealthEnrichment(args: {
	marketplaceCode: string;
	snapshots: { capturedAt: string; snapshot: PerformanceSnapshot }[]; // newest first, already limited to the focus marketplaces
	notifications: StatusChange[]; // newest first
	now: Date;
}): HealthEnrichment {
	const history = args.snapshots.map(({ capturedAt, snapshot }) => ({
		at: capturedAt, status: accountStatus(snapshot.marketplaces), ahr: worstAhr(snapshot.marketplaces),
		ahrStatus: snapshot.marketplaces.find((m) => m.ahrStatus)?.ahrStatus ?? null
	}));
	// Status changes: from notifications, plus changes visible between two saved reports.
	const changes: StatusChange[] = [...args.notifications];
	for (let i = 0; i + 1 < history.length; i++) {
		const a = history[i], b = history[i + 1];
		if (a.status && b.status && a.status !== b.status && !changes.some((c) => c.current === a.status && Math.abs(Date.parse(c.at) - Date.parse(a.at)) < 86_400_000)) {
			changes.push({ at: a.at, previous: b.status, current: a.status });
		}
	}
	changes.sort((x, y) => y.at.localeCompare(x.at));
	const newest = history[0], oldest = history[history.length - 1];
	const ahrChange = newest && oldest && history.length > 1 && newest.ahr !== null && oldest.ahr !== null && newest.ahr !== oldest.ahr
		? { from: oldest.ahr, to: newest.ahr, days: Math.max(1, Math.round((Date.parse(newest.at) - Date.parse(oldest.at)) / 86_400_000)) } : null;
	const badMetrics = args.snapshots[0] ? badMetricsOf(args.snapshots[0].snapshot.marketplaces) : [];
	const part = { history: history.slice(0, 30), statusChanges: changes.slice(0, 10), badMetrics, ahrChange, reportsUsed: history.length, latestReportAt: newest?.at ?? null };
	return {
		kind: 'account_health', forKey: healthKey(newest?.at ?? null, changes[0]?.at ?? null), enrichedAt: args.now.toISOString(),
		dataHash: createHash('sha1').update(JSON.stringify([part.history, part.statusChanges, part.badMetrics])).digest('hex').slice(0, 16),
		marketplace: args.marketplaceCode, ...part, unavailable: [], lines: renderHealthLines(part)
	};
}

/** The detail only changes with a new report or a new status change, so that is its key. */
export const healthKey = (latestReportAt: string | null, latestChangeAt: string | null): string =>
	createHash('sha1').update(`${latestReportAt ?? ''}|${latestChangeAt ?? ''}`).digest('hex').slice(0, 16);
