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

export interface CaseContext {
	finding: {
		id: string;
		issueType: IssueTypeKey;
		severity: Severity;
		confidence: 'high' | 'low';
		title: string;
		firstSeenAt: string;
		lastSeenAt: string;
		evidence: Record<string, unknown> & { items?: EvidenceItem[]; summary?: string; expediteBy?: string | null };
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

export function buildCaseDescription(ctx: CaseContext): string {
	const def = issueType(ctx.finding.issueType);
	const ev = ctx.finding.evidence;
	const items = ev.items ?? [];
	const lines: string[] = [
		'Opened automatically by the Amazon account monitor (SP-API).',
		'',
		`Issue: ${def.label}`,
		`Severity: ${ctx.finding.severity} · Confidence: ${ctx.finding.confidence}`,
		`Store: ${ctx.store.name}${ctx.store.sellerId ? ` · Seller ID ${ctx.store.sellerId}` : ''}${ctx.store.marketplaces ? ` · ${ctx.store.marketplaces}` : ''}`,
		`First detected: ${ctx.finding.firstSeenAt} · Last seen: ${ctx.finding.lastSeenAt}`
	];
	if (ev.expediteBy) lines.push(`EXPEDITE: 48-hour appeal window ends ${ev.expediteBy}`);
	lines.push('', 'What Amazon reported:', ev.summary ?? ctx.finding.title);

	if (items.length) {
		lines.push('', `Items (${items.length}${typeof ev.itemsTotal === 'number' && ev.itemsTotal > items.length ? ` of ${ev.itemsTotal}` : ''}):`);
		for (const i of items.slice(-25)) lines.push(`• ${fmtItem(i)}`);
		if (items.length > 25) lines.push(`• … ${items.length - 25} more in Amazon_Evidence__c`);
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
	lines.push(`Monitor finding id: ${ctx.finding.id}`);
	return clip(lines.join('\n'), SF_DESCRIPTION_MAX);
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
