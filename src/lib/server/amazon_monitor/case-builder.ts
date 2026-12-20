/**
 * Builds the Salesforce Case for a finding — PURE. Everything the case worker
 * needs is gathered here from the different places we hold it:
 *   - the finding itself (what Amazon reported, per-item detail)
 *   - the latest Account Health snapshot (status, AHR, ODR/LSR/PFCR/VTR, violations)
 *   - connection health (is the data trustworthy / current?)
 *   - the store + account links (Store__c, Account, point-of-contact Contact)
 *   - other active findings on the store (the 360° view)
 * Human-readable text goes to Description; the same data as JSON goes to
 * Amazon_Evidence__c so Flows/reports can use it.
 */
import { issueType, SOURCES, type IssueTypeKey, type Severity, type SourceKey } from './catalog';
import type { EvidenceItem } from './detectors';
import { POLICY_LABELS, type PerformanceSnapshot } from './performance';
import { SF_CASE_FIELDS, SF_COMMENT_MAX, SF_DESCRIPTION_MAX, SF_EVIDENCE_MAX } from './sf-schema';
import { marketplaceIdToCode } from '../spapi_reports';
import { createHash } from 'node:crypto';
import type { IssueReference } from './references';

/** Case.Origin for every Case the admin sync creates. The picklist value must exist in Salesforce. */
export const ADMIN_SYNC_CASE_ORIGIN = 'WebApp-Api-Salesforce';

/** The part of a Case description the monitor owns and rewrites; everything outside it belongs to people. */
export const MONITOR_BLOCK_START = '===== Amazon monitor (updated automatically — write your notes outside these lines) =====';
export const MONITOR_BLOCK_END = '===== end Amazon monitor =====';

export interface CaseContext {
	finding: {
		id: string;
		issueType: IssueTypeKey;
		severity: Severity;
		confidence: 'high' | 'low';
		title: string;
		firstSeenAt: string;
		lastSeenAt: string;
		evidence: Record<string, unknown> & { items?: EvidenceItem[]; summary?: string; expediteBy?: string | null; enrichment?: unknown };
		sources: SourceKey[];
	};
	store: {
		id: string;
		name: string;
		sellerId: string | null;
		marketplaces: string | null;
		sfdcStoreId: string;
		sfdcAccountId: string;
		sfdcContactId: string | null;
	};
	health: {
		spapiHealth: string;
		spapiCheckedAt: string | null;
		spnHealth: string;
		accountStatus: string | null;
		ahrScore: number | null;
	} | null;
	performance: PerformanceSnapshot | null;
	otherFindings: { issueType: IssueTypeKey; title: string; status: string; sfdcCaseId: string | null }[];
	recordTypeId: string | null;
	caseOrigin: string | null;
	/** Who sent it, e.g. "admin Jane": shown in the first line instead of "Opened automatically". */
	openedBy?: string | null;
	/** Why the issue was raised (rule, detail, observed value, threshold). */
	reason?: { rule: string; detail: string; observed?: unknown; threshold?: unknown } | null;
	/** Amazon status of the issue: set when Amazon no longer reports it. */
	resolvedAt?: string | null;
	/** Quick links, steps and notes for the technician. */
	reference?: IssueReference | null;
	/** Latest history lines, newest first. */
	history?: { at: string; label: string; detail: string | null }[];
}

const PRIORITY: Record<Severity, string> = { critical: 'High', high: 'High', medium: 'Medium', low: 'Low' };

function pct(v: number | null | undefined): string {
	return v === null || v === undefined ? 'n/a' : `${(v * 100).toFixed(2)}%`;
}

function clip(s: string, max: number): string {
	return s.length <= max ? s : `${s.slice(0, max - 20)}\n…[truncated]`;
}

function fmtItem(i: EvidenceItem): string {
	const { key: _key, ...rest } = i;
	return Object.entries(rest)
		.filter(([, v]) => v !== null && v !== undefined && v !== '')
		.map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
		.join(' · ');
}

export function performanceLines(perf: PerformanceSnapshot | null): string[] {
	if (!perf) return ['No Account Health report on file yet.'];
	const lines = [`Account Health report of ${perf.capturedAt}${perf.reportId ? ` (report ${perf.reportId})` : ''}:`];
	for (const m of perf.marketplaces) {
		const code = marketplaceIdToCode(m.marketplaceId) ?? m.marketplaceId;
		lines.push(`• ${code}: status ${m.accountStatus ?? 'n/a'}, AHR ${m.ahrScore ?? 'n/a'}${m.ahrStatus ? ` (${m.ahrStatus})` : ''}`);
		for (const c of m.odr) lines.push(`    ODR ${c.channel} ${pct(c.rate)} [${c.status ?? '?'}] — orders ${c.denominator ?? '?'}, neg. feedback ${c.negativeFeedback ?? '?'}, A-to-z ${c.claims ?? '?'}, chargebacks ${c.chargebacks ?? '?'}`);
		if (m.lsr) lines.push(`    LSR ${pct(m.lsr.rate)} [${m.lsr.status ?? '?'}]`);
		if (m.pfcr) lines.push(`    PFCR ${pct(m.pfcr.rate)} [${m.pfcr.status ?? '?'}]`);
		if (m.vtr) lines.push(`    VTR ${pct(m.vtr.rate)} [${m.vtr.status ?? '?'}]`);
		const violations = Object.entries(m.policy).filter(([, p]) => (p.count ?? 0) > 0);
		if (violations.length) {
			lines.push(`    Violations: ${violations.map(([k, p]) => `${POLICY_LABELS[k] ?? k} ${p.count}`).join(', ')}`);
		}
	}
	return lines;
}

function descriptionLines(ctx: CaseContext): string[] {
	const def = issueType(ctx.finding.issueType);
	const ev = ctx.finding.evidence;
	const items = ev.items ?? [];
	const lines: string[] = [
		ctx.openedBy ? `Sent to Salesforce by ${ctx.openedBy} from the Amazon account monitor (SP-API).` : 'Opened automatically by the Amazon account monitor (SP-API).',
		'',
		`Issue: ${def.label}`,
		`Severity: ${ctx.finding.severity} · Confidence: ${ctx.finding.confidence}`,
		`Store: ${ctx.store.name}${ctx.store.sellerId ? ` · Seller ID ${ctx.store.sellerId}` : ''}${ctx.store.marketplaces ? ` · ${ctx.store.marketplaces}` : ''}`,
		`First detected: ${ctx.finding.firstSeenAt} · Last seen: ${ctx.finding.lastSeenAt}`
	];
	if (ev.expediteBy) lines.push(`EXPEDITE: 48-hour appeal window ends ${ev.expediteBy}`);
	if (ctx.resolvedAt) lines.push(`AMAZON NO LONGER REPORTS THIS (since ${ctx.resolvedAt}). Verify, then close the case if the work is complete.`);
	lines.push('', 'What Amazon reported:', ev.summary ?? ctx.finding.title);
	if (ctx.reason) {
		lines.push('', 'Why it was found:', ctx.reason.detail);
		if (ctx.reason.observed !== undefined && ctx.reason.observed !== null) lines.push(`Observed: ${typeof ctx.reason.observed === 'object' ? JSON.stringify(ctx.reason.observed) : String(ctx.reason.observed)} · Threshold: ${ctx.reason.threshold === undefined || ctx.reason.threshold === null ? 'n/a' : typeof ctx.reason.threshold === 'object' ? JSON.stringify(ctx.reason.threshold) : String(ctx.reason.threshold)}`);
	}

	if (items.length) {
		lines.push('', `Items (${items.length}${typeof ev.itemsTotal === 'number' && ev.itemsTotal > items.length ? ` of ${ev.itemsTotal}` : ''}):`);
		for (const i of items.slice(-25)) lines.push(`• ${fmtItem(i)}`);
		if (items.length > 25) lines.push(`• … ${items.length - 25} more in Amazon_Evidence__c`);
	}

	const enrichment = ev.enrichment as { lines?: unknown } | undefined;
	if (Array.isArray(enrichment?.lines) && enrichment.lines.length) {
		lines.push('', 'Details collected from Amazon:', ...(enrichment.lines as unknown[]).filter((l): l is string => typeof l === 'string').slice(0, 40));
	}

	lines.push('', ...performanceLines(ctx.performance));

	if (ctx.health) {
		lines.push(
			'',
			`Connection: SP-API ${ctx.health.spapiHealth}${ctx.health.spapiCheckedAt ? ` (checked ${ctx.health.spapiCheckedAt})` : ''} · Notifications ${ctx.health.spnHealth}`
		);
	}
	if (ctx.otherFindings.length) {
		lines.push('', 'Other active issues on this store:');
		for (const o of ctx.otherFindings.slice(0, 15)) {
			lines.push(`• ${issueType(o.issueType).label}: ${o.title} [${o.status}${o.sfdcCaseId ? ` · case ${o.sfdcCaseId}` : ''}]`);
		}
	}

	lines.push('', `How it was detected: ${def.detect}`);
	lines.push(`Sources: ${ctx.finding.sources.map((s) => SOURCES[s]?.label ?? s).join(', ')}`);
	if (def.gaps) lines.push(`Limits: ${def.gaps}`);
	if (ctx.reference) {
		lines.push('', 'Where to look in Amazon:', ctx.reference.mainLink.url);
		for (const l of ctx.reference.directLinks) lines.push(`${l.label}: ${l.url}`);
		ctx.reference.steps.forEach((st, n) => lines.push(`${n + 1}. ${st}`));
		for (const n of ctx.reference.notes) lines.push(`- ${n}`);
	}
	if (ctx.history?.length) {
		lines.push('', 'Recent history:');
		for (const h of ctx.history.slice(0, 10)) lines.push(`• ${h.at} — ${h.label}${h.detail ? `: ${h.detail}` : ''}`);
	}
	lines.push(`Monitor finding id: ${ctx.finding.id}`);
	return lines;
}

export function buildCaseDescription(ctx: CaseContext): string {
	return clip(descriptionLines(ctx).join('\n'), SF_DESCRIPTION_MAX);
}

/** The text between the monitor markers, for a Case description. */
export function buildMonitorBlock(ctx: CaseContext): string {
	const body = descriptionLines(ctx).join('\n');
	return `${MONITOR_BLOCK_START}\n${clip(body, SF_DESCRIPTION_MAX - 400)}\n${MONITOR_BLOCK_END}`;
}

/**
 * Put a new monitor block into a Case description without touching what people
 * wrote. Replaces the old block; if there is none (a person deleted the
 * markers) the block is appended below their text. Always within the Salesforce limit.
 */
export function mergeMonitorBlock(current: string | null | undefined, block: string, max = SF_DESCRIPTION_MAX): string {
	const text = current ?? '';
	const start = text.indexOf(MONITOR_BLOCK_START);
	const end = start >= 0 ? text.indexOf(MONITOR_BLOCK_END, start) : -1;
	let before = text;
	let after = '';
	if (start >= 0 && end >= 0) {
		before = text.slice(0, start);
		after = text.slice(end + MONITOR_BLOCK_END.length);
	} else if (text.trim()) {
		before = `${text.replace(/\s+$/, '')}\n\n`;
	} else {
		before = '';
	}
	const room = max - before.length - after.length;
	if (room < 500) return text.length <= max ? text : clip(text, max); // people's text fills the field: leave it alone
	return `${before}${block.length <= room ? block : `${block.slice(0, room - MONITOR_BLOCK_END.length - 2)}\n${MONITOR_BLOCK_END}`}${after}`;
}

/**
 * A fingerprint of what the Case should say. "Last seen" and "connection checked"
 * change every hour without meaning anything, so they are left out: an issue that
 * did not really change sends nothing.
 */
export function contentHash(ctx: CaseContext): string {
	const stable: CaseContext = {
		...ctx,
		finding: { ...ctx.finding, lastSeenAt: '' },
		health: ctx.health ? { ...ctx.health, spapiCheckedAt: null } : null,
		history: undefined
	};
	return createHash('sha256').update(buildMonitorBlock(stable)).digest('hex').slice(0, 32);
}

/** Comment that tells people the Amazon section changed (Salesforce notifies on comments, not on edits). */
export function buildUpdateComment(issue: IssueTypeKey, title: string, changes: string[]): string {
	const lines = [`Amazon account monitor updated the Amazon section of this case — ${issueType(issue).label}.`, title];
	for (const c of changes.slice(0, 10)) lines.push(`• ${c}`);
	return clip(lines.join('\n'), SF_COMMENT_MAX);
}

export function buildCasePayload(ctx: CaseContext): Record<string, unknown> {
	const def = issueType(ctx.finding.issueType);
	const evidenceJson = JSON.stringify({
		finding: { id: ctx.finding.id, issueType: ctx.finding.issueType, label: def.label, severity: ctx.finding.severity, confidence: ctx.finding.confidence, firstSeenAt: ctx.finding.firstSeenAt, lastSeenAt: ctx.finding.lastSeenAt, sources: ctx.finding.sources },
		evidence: ctx.finding.evidence,
		accountHealth: ctx.performance,
		connection: ctx.health,
		otherFindings: ctx.otherFindings
	});
	const payload: Record<string, unknown> = {
		Subject: clip(`${def.label}: ${ctx.finding.title}`, 255),
		Description: buildCaseDescription(ctx),
		Status: 'New',
		Priority: PRIORITY[ctx.finding.severity],
		AccountId: ctx.store.sfdcAccountId,
		[SF_CASE_FIELDS.store]: ctx.store.sfdcStoreId,
		[SF_CASE_FIELDS.issueType]: def.label,
		[SF_CASE_FIELDS.detectedAt]: ctx.finding.firstSeenAt,
		[SF_CASE_FIELDS.evidence]: evidenceJson.length > SF_EVIDENCE_MAX ? JSON.stringify({ truncated: true, finding: ctx.finding.id, summary: ctx.finding.evidence.summary ?? null }) : evidenceJson
	};
	if (ctx.finding.evidence.expediteBy) payload[SF_CASE_FIELDS.expediteBy] = ctx.finding.evidence.expediteBy;
	if (ctx.store.sfdcContactId) payload.ContactId = ctx.store.sfdcContactId;
	if (ctx.recordTypeId) payload.RecordTypeId = ctx.recordTypeId;
	if (ctx.caseOrigin) payload.Origin = ctx.caseOrigin;
	return payload;
}

/** Comment appended when an active finding gains items while its case is open. */
export function buildNewItemsComment(issue: IssueTypeKey, summary: string, newItems: EvidenceItem[]): string {
	const lines = [`Amazon account monitor — new ${issueType(issue).label} activity:`, summary, ''];
	for (const i of newItems.slice(0, 30)) lines.push(`• ${fmtItem(i)}`);
	if (newItems.length > 30) lines.push(`• … ${newItems.length - 30} more`);
	return clip(lines.join('\n'), SF_COMMENT_MAX);
}

export function buildLinkedComment(issue: IssueTypeKey, title: string, summary: string, findingId: string): string {
	return clip(
		`Amazon account monitor detected this issue again and linked it to this open case instead of opening a new one.\n${issueType(issue).label}: ${title}\n${summary}\nFinding id: ${findingId}`,
		SF_COMMENT_MAX
	);
}

export function buildResolvedComment(issue: IssueTypeKey, title: string): string {
	return `Amazon account monitor: Amazon no longer reports "${title}" (${issueType(issue).label}). Verify and close the case if the work is complete.`;
}
