/**
 * History of what changed between two checks of a store. Health rows and
 * findings are updated in place, so this log is what shows how things moved
 * over time. The diff functions are pure.
 */
import { sql } from '../db';
import { POLICY_LABELS, type MarketplacePerformance, type PerformanceSnapshot } from './performance';
import type { ListingIssueItem } from './detectors';
import { marketplaceIdToCode } from '../spapi_reports';

export type ChangeArea = 'connection' | 'subscriptions' | 'account' | 'performance' | 'policy' | 'listings' | 'marketplace' | 'finance' | 'finding';

export interface Change {
	area: ChangeArea;
	subject: string;
	from: string | null;
	to: string | null;
}

export async function recordChanges(storeId: string, changes: Change[]): Promise<void> {
	for (const c of changes.slice(0, 200)) {
		await sql`
			INSERT INTO spapi_monitor_changes (store_id, area, subject, old_value, new_value)
			VALUES (${storeId}, ${c.area}, ${c.subject.slice(0, 300)}, ${c.from?.slice(0, 500) ?? null}, ${c.to?.slice(0, 500) ?? null})
		`;
	}
}

/** A change entry when the two values differ, otherwise nothing. */
export function changed(area: ChangeArea, subject: string, from: unknown, to: unknown): Change[] {
	const text = (v: unknown) => (v === null || v === undefined ? null : String(v));
	return text(from) === text(to) ? [] : [{ area, subject, from: text(from), to: text(to) }];
}

const mp = (id: string) => marketplaceIdToCode(id) ?? id;
const rate = (m: { rate: number | null; status: string | null } | null | undefined) =>
	m && m.rate !== null ? `${(m.rate * 100).toFixed(2)}%${m.status ? ` (${m.status})` : ''}` : null;

function rates(m: MarketplacePerformance): [string, string | null][] {
	return [
		...m.odr.map((o): [string, string | null] => [`Order defect rate ${o.channel}`, rate(o)]),
		['Late shipment rate', rate(m.lsr)],
		['Pre-fulfilment cancel rate', rate(m.pfcr)],
		['Valid tracking rate', rate(m.vtr)],
		['On-time delivery rate', rate(m.otdr)]
	];
}

export function diffPerformance(prev: PerformanceSnapshot, next: PerformanceSnapshot): Change[] {
	const out: Change[] = [];
	for (const m of next.marketplaces) {
		const old = prev.marketplaces.find((x) => x.marketplaceId === m.marketplaceId);
		if (!old) continue;
		const label = mp(m.marketplaceId);
		out.push(...changed('account', `${label} account status`, old.accountStatus, m.accountStatus));
		out.push(...changed('account', `${label} Account Health Rating`, old.ahrScore, m.ahrScore));
		const before = new Map(rates(old));
		for (const [name, value] of rates(m)) out.push(...changed('performance', `${label} ${name}`, before.get(name) ?? null, value));
		for (const [key, v] of Object.entries(m.policy)) {
			out.push(...changed('policy', `${label} ${POLICY_LABELS[key] ?? key}`, old.policy[key]?.count ?? null, v.count));
		}
	}
	return out;
}

type Listing = Pick<ListingIssueItem, 'marketplaceId' | 'sku' | 'issues'>;

export function diffListings(prev: Listing[], next: Listing[]): Change[] {
	const index = (list: Listing[]) => new Map(list.map((i) => [`${mp(i.marketplaceId)} SKU ${i.sku}`, i.issues.map((x) => x.code).sort().join(', ')]));
	const a = index(prev);
	const b = index(next);
	return [...new Set([...a.keys(), ...b.keys()])].flatMap((k) => changed('listings', k, a.get(k) ?? null, b.get(k) ?? null));
}

export type Participation = { marketplaceId: string; isParticipating: boolean; hasSuspendedListings: boolean };

export function diffParticipations(prev: Participation[], next: Participation[]): Change[] {
	return next.flatMap((p) => {
		const old = prev.find((x) => x.marketplaceId === p.marketplaceId);
		if (!old) return [];
		return [
			...changed('marketplace', `${mp(p.marketplaceId)} participating`, old.isParticipating, p.isParticipating),
			...changed('marketplace', `${mp(p.marketplaceId)} has suspended listings`, old.hasSuspendedListings, p.hasSuspendedListings)
		];
	});
}
