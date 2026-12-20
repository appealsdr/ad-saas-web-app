/**
 * Pure rules for turning a fresh detection into the stored finding row.
 * The DB layer (issue-scan.ts) only executes what these functions decide.
 */
import { SEVERITY_RANK, type IssueTypeKey, type Severity } from './catalog';
import type { DetectedFinding, EvidenceItem } from './detectors';

export type FindingStatus = 'open' | 'review' | 'case_created' | 'linked_existing' | 'suppressed' | 'resolved';

/** Cap on items kept on one finding (the case gets a summary + the newest items). */
export const MAX_STORED_ITEMS = 200;

export interface StoredFinding {
	id: string;
	status: FindingStatus;
	severity: Severity;
	confidence: 'high' | 'low';
	evidence: Record<string, unknown> & { items?: EvidenceItem[]; enrichment?: unknown };
	sfdcCaseId: string | null;
}

/** A finding may open a Case only if its type is auto-cased AND Amazon's signal was explicit. */
export function qualifiesForCase(f: Pick<DetectedFinding, 'issueType' | 'confidence'>, autoCaseTypes: ReadonlySet<IssueTypeKey>): boolean {
	return f.confidence === 'high' && autoCaseTypes.has(f.issueType);
}

export function initialStatus(f: DetectedFinding, autoCaseTypes: ReadonlySet<IssueTypeKey>): FindingStatus {
	return qualifiesForCase(f, autoCaseTypes) ? 'open' : 'review';
}

export function buildEvidence(f: DetectedFinding, items: EvidenceItem[]): StoredFinding['evidence'] {
	return {
		...f.evidence,
		summary: f.summary,
		reason: f.reason,
		expediteBy: f.expediteBy,
		items: items.slice(-MAX_STORED_ITEMS),
		itemsTotal: items.length
	};
}

export interface MergeResult {
	severity: Severity;
	confidence: 'high' | 'low';
	status: FindingStatus;
	evidence: StoredFinding['evidence'];
	/** Items not seen before on this finding — appended to an existing case as a comment. */
	newItems: EvidenceItem[];
	/** Became case-worthy on this run (review → open). */
	escalated: boolean;
}

export function mergeFinding(existing: StoredFinding, detected: DetectedFinding, autoCaseTypes: ReadonlySet<IssueTypeKey>): MergeResult {
	const known = new Set((existing.evidence.items ?? []).map((i) => i.key));
	const newItems = detected.items.filter((i) => !known.has(i.key));
	const items = [...(existing.evidence.items ?? []), ...newItems];

	const severity = SEVERITY_RANK[detected.severity] > SEVERITY_RANK[existing.severity] ? detected.severity : existing.severity;
	const confidence = existing.confidence === 'high' || detected.confidence === 'high' ? 'high' : 'low';

	let status = existing.status;
	let escalated = false;
	if (existing.status === 'review' && !existing.sfdcCaseId && qualifiesForCase({ issueType: detected.issueType, confidence }, autoCaseTypes)) {
		status = 'open';
		escalated = true;
	}
	// What the scan collected separately (enrichment) is not part of a detection: keep it.
	const evidence = buildEvidence(detected, items);
	if (existing.evidence.enrichment !== undefined) evidence.enrichment = existing.evidence.enrichment;
	return { severity, confidence, status, evidence, newItems, escalated };
}
