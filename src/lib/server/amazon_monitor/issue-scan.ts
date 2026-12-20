/**
 * Job: spapi-issue-scan (hourly).
 *
 * Per store (skipping stores whose connection is "lost"):
 *   collect → detect → record findings → (maybe) open Salesforce Cases.
 *
 * Collect (each source fails independently; a missing source never resolves
 * findings it did not evaluate):
 *   - Account Health report (GET_V2_SELLER_PERFORMANCE_REPORT): requested when
 *     the latest snapshot is older than PERFORMANCE_REPORT_MAX_AGE_HOURS,
 *     collected on a later run (async — no polling inside a request)
 *   - listings with ERROR issues (searchListingsItems, bounded pages)
 *   - Finances: A-to-z claims + chargebacks since the stored cursor
 *   - marketplace participations (hasSuspendedListings)
 *   - SPN: latest ACCOUNT_STATUS_CHANGED for the store
 *
 * Safety:
 *   - findings are upserted on a partial unique index → one active finding per
 *     (store, type, subject); repeated detections only update it
 *   - only findings with status "open" (explicit Amazon signal + auto-case type)
 *     ever become cases; everything else waits in "review"
 *   - cases need canCreateCases (3 switches), respect per-run and
 *     per-store-per-day caps, link to an existing open case instead of
 *     duplicating, and are upserted by finding id (crash-safe)
 *   - first run for a store is a baseline: no finance history import,
 *     pre-existing violations are review-only
 */
import { sql } from '../db';
import { logError, describeError } from '../error_log';
import { fetchMarketplaceParticipations } from '../spapi';
import { monitorAccessToken } from './tokens';
import { timed, traceStep } from './trace';
import { changed, diffListings, diffParticipations, diffPerformance, recordChanges, type Change, type Participation } from './changes';
import { marketplaceIdsForCodes } from '../spapi_reports';
import { getCaseCustomRecordTypeId } from '../salesforce/service-cases';
import { canCreateCases, storeAllowed } from './config';
import { refreshSyncedCases } from './issue-sync';
import { canReadCaseStatus, refreshCaseStatuses } from './case-status';
import { enrichStoreIssues } from './enrich-run';
import { issueType, ISSUE_TYPE_BY_KEY, SEVERITY_RANK, type IssueTypeKey, type Severity, type SourceKey } from './catalog';
import { detectFindings, effectiveAccountStatus, type DetectedFinding, type DetectionResult, type EvidenceItem, type FinanceItem, type ListingIssueItem } from './detectors';
import { diffIssue, reasonOf, recordIssueEvents, sourceRefOf } from './issue-events';
import { buildEvidence, initialStatus, mergeFinding, type FindingStatus, type StoredFinding } from './findings';
import { normalizePerformanceReport, type PerformanceSnapshot } from './performance';
import { readAccountStatusChange, type AccountStatus } from './spn-types';
import { createReport, downloadReportDocument, getReport, listClaimAndChargebackEvents, searchListingsWithIssues } from './spapi-client';
import { acquireLease, batchResult, ensureHealthRow, nextStoreBatch, releaseLease, type JobBatchResult, type JobContext, type MonitoredStore } from './jobs';
import { buildCasePayload, buildLinkedComment, buildNewItemsComment, buildResolvedComment, type CaseContext } from './case-builder';
import { addCaseComment, closedCaseIds, findOpenCase, upsertCase } from './salesforce-sync';

const PERFORMANCE_REPORT = 'GET_V2_SELLER_PERFORMANCE_REPORT';
const STALE_REPORT_MS = 6 * 3600 * 1000;
const NA_MARKETPLACES = new Set(['ATVPDKIKX0DER', 'A2EUQ1WTGCTBG2', 'A1AM78C64UM0Y8', 'A2Q3Y263D00KWC']);

interface PendingComment {
	findingId: string;
	caseId: string;
	storeId: string;
	issueType: IssueTypeKey;
	kind: 'items' | 'resolved';
	title: string;
	summary: string;
	newItems: EvidenceItem[];
	detected?: DetectedFinding;
}

// ─── Collect ──────────────────────────────────────────────────────────────

async function latestSnapshots(storeId: string, kind: string, n = 2): Promise<{ data: unknown; captured_at: Date }[]> {
	return sql<{ data: unknown; captured_at: Date }[]>`
		SELECT data, captured_at FROM spapi_snapshots WHERE store_id = ${storeId} AND kind = ${kind}
		ORDER BY captured_at DESC LIMIT ${n}
	`;
}

/** Keep only the focus marketplaces of a saved report (older reports may include others). */
function inFocus(snapshot: PerformanceSnapshot | null, focusIds: ReadonlySet<string>): PerformanceSnapshot | null {
	return snapshot ? { ...snapshot, marketplaces: snapshot.marketplaces.filter((m) => focusIds.has(m.marketplaceId)) } : null;
}

async function ensurePerformance(ctx: JobContext, store: MonitoredStore, token: string, marketplaceIds: string[]) {
	const [inflight] = await sql<{ id: string; report_id: string | null; requested_at: Date }[]>`
		SELECT id, report_id, requested_at FROM spapi_report_requests
		WHERE store_id = ${store.id} AND report_type = ${PERFORMANCE_REPORT} AND status = 'requested' LIMIT 1
	`;
	try {
		if (inflight?.report_id) {
			const st = await getReport(token, inflight.report_id);
			if (st.processingStatus === 'DONE' && st.reportDocumentId) {
				const raw = JSON.parse(await downloadReportDocument(token, st.reportDocumentId));
				const snapshot = normalizePerformanceReport(raw, { capturedAt: new Date(), reportId: inflight.report_id });
				await sql`INSERT INTO spapi_snapshots (store_id, kind, data, source_ref) VALUES (${store.id}, 'performance', ${sql.json(snapshot as unknown as Parameters<typeof sql.json>[0])}, ${inflight.report_id})`;
				await sql`UPDATE spapi_report_requests SET status = 'done', completed_at = now() WHERE id = ${inflight.id}`;
				ctx.bump('performance_reports_collected');
				const [newest, older] = await latestSnapshots(store.id, 'performance', 2);
				if (older) await recordChanges(store.id, diffPerformance(older.data as PerformanceSnapshot, newest.data as PerformanceSnapshot));
				traceStep('Account Health report', 'ok', 'Report collected from Amazon and saved.');
			} else if (st.processingStatus === 'CANCELLED' || st.processingStatus === 'FATAL') {
				await sql`UPDATE spapi_report_requests SET status = ${st.processingStatus === 'CANCELLED' ? 'cancelled' : 'failed'}, completed_at = now(), error = ${st.processingStatus} WHERE id = ${inflight.id}`;
				ctx.bump('performance_reports_failed');
				traceStep('Account Health report', 'error', `Amazon ended the report as ${st.processingStatus}.`);
			} else if (Date.now() - inflight.requested_at.getTime() > STALE_REPORT_MS) {
				await sql`UPDATE spapi_report_requests SET status = 'failed', completed_at = now(), error = 'stale' WHERE id = ${inflight.id}`;
				traceStep('Account Health report', 'error', 'The request was older than 6 hours without finishing and was dropped.');
			} else {
				traceStep('Account Health report', 'info', `Amazon is still preparing it (${st.processingStatus}). Run the check again in a few minutes.`);
			}
		} else if (marketplaceIds.length) {
			const [latest] = await latestSnapshots(store.id, 'performance', 1);
			const maxAge = ctx.cfg.performanceReportMaxAgeHours * 3600 * 1000;
			if (!latest || Date.now() - latest.captured_at.getTime() > maxAge) {
				const reportId = await createReport(token, PERFORMANCE_REPORT, marketplaceIds);
				await sql`
					INSERT INTO spapi_report_requests (store_id, report_type, marketplace_ids, report_id)
					VALUES (${store.id}, ${PERFORMANCE_REPORT}, ${marketplaceIds}, ${reportId})
					ON CONFLICT DO NOTHING
				`;
				ctx.bump('performance_reports_requested');
				traceStep('Account Health report', 'info', 'Requested a new report. Run the check again in a few minutes to collect it.');
			} else {
				traceStep('Account Health report', 'info', `Using the saved report from ${latest.captured_at.toISOString()}.`);
			}
		}
	} catch (e) {
		ctx.bump('performance_report_errors');
		traceStep('Account Health report', 'error', describeError(e).errorMessage);
		await logError({ source: 'amazon_monitor.issue_scan', operation: 'performance_report', severity: 'warn', accountId: store.accountId, errorMessage: describeError(e).errorMessage, context: { storeId: store.id } });
	}
	const snaps = await latestSnapshots(store.id, 'performance', 2);
	return { latest: (snaps[0]?.data as PerformanceSnapshot) ?? null, previous: (snaps[1]?.data as PerformanceSnapshot) ?? null };
}

async function scanListings(ctx: JobContext, store: MonitoredStore, token: string, marketplaceIds: string[]): Promise<ListingIssueItem[] | null> {
	if (ctx.cfg.listingIssuePages === 0 || !store.sellerId || marketplaceIds.length === 0) {
		traceStep('Listings', 'warn', !store.sellerId ? 'Skipped: the store has no Seller ID.' : marketplaceIds.length === 0 ? 'Skipped: the store has no marketplace in the monitor focus.' : 'Skipped: listing pages is set to 0.');
		return null;
	}
	const items: ListingIssueItem[] = [];
	let pagesLeft = ctx.cfg.listingIssuePages;
	try {
		for (const marketplaceId of marketplaceIds) {
			let pageToken: string | undefined;
			do {
				if (pagesLeft-- <= 0 || ctx.timeLeft() <= 0) break;
				const page = await searchListingsWithIssues(token, store.sellerId, marketplaceId, pageToken);
				items.push(...page.items);
				pageToken = page.nextToken ?? undefined;
			} while (pageToken);
		}
	} catch (e) {
		ctx.bump('listing_scan_errors');
		traceStep('Listings', 'error', describeError(e).errorMessage);
		await logError({ source: 'amazon_monitor.issue_scan', operation: 'listings', severity: 'warn', accountId: store.accountId, errorMessage: describeError(e).errorMessage, context: { storeId: store.id } });
		return null; // not scanned → listing findings are left as they are
	}
	const [before] = await latestSnapshots(store.id, 'listing_issues', 1);
	if (before) await recordChanges(store.id, diffListings((before.data as { items: ListingIssueItem[] }).items, items.slice(0, 500)));
	traceStep('Listings', items.length ? 'warn' : 'ok', `${items.length} listing(s) with errors.`);
	await sql`INSERT INTO spapi_snapshots (store_id, kind, data) VALUES (${store.id}, 'listing_issues', ${sql.json({ count: items.length, items: items.slice(0, 500) } as unknown as Parameters<typeof sql.json>[0])})`;
	ctx.bump('listings_with_errors', items.length);
	return items;
}

async function scanFinances(
	ctx: JobContext,
	store: MonitoredStore,
	token: string,
	cursors: Record<string, string>
): Promise<{ events: { guaranteeClaims: FinanceItem[]; chargebacks: FinanceItem[] } | null; cursors: Record<string, string> }> {
	const now = Date.now();
	const before = new Date(now - 5 * 60 * 1000); // PostedBefore must trail "now"
	const after = cursors.finances_posted_after ? new Date(cursors.finances_posted_after) : null;
	if (!after) {
		// Baseline: start watching from now. Importing history would open cases for old claims.
		traceStep('Claims and chargebacks', 'info', 'First check: watching starts from now. Older claims are not imported.');
		return { events: null, cursors: { ...cursors, finances_posted_after: before.toISOString() } };
	}
	const windowEnd = new Date(Math.min(before.getTime(), after.getTime() + 7 * 86_400_000));
	if (windowEnd <= after) return { events: { guaranteeClaims: [], chargebacks: [] }, cursors };
	const out = { guaranteeClaims: [] as FinanceItem[], chargebacks: [] as FinanceItem[] };
	try {
		let next: string | undefined;
		let pages = 0;
		do {
			const page = await listClaimAndChargebackEvents(token, after, windowEnd, next);
			out.guaranteeClaims.push(...page.guaranteeClaims);
			out.chargebacks.push(...page.chargebacks);
			next = page.nextToken ?? undefined;
		} while (next && ++pages < 10 && ctx.timeLeft() > 0);
		if (next) ctx.note('finance_window_truncated', store.id);
	} catch (e) {
		ctx.bump('finance_errors');
		traceStep('Claims and chargebacks', 'error', describeError(e).errorMessage);
		await logError({ source: 'amazon_monitor.issue_scan', operation: 'finances', severity: 'warn', accountId: store.accountId, errorMessage: describeError(e).errorMessage, context: { storeId: store.id } });
		return { events: null, cursors }; // cursor not advanced → retried next run
	}
	const found = out.guaranteeClaims.length + out.chargebacks.length;
	traceStep('Claims and chargebacks', found ? 'warn' : 'ok', `${out.guaranteeClaims.length} A-to-z claim(s) and ${out.chargebacks.length} chargeback(s) posted since ${after.toISOString()}.`);
	if (found) {
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data) VALUES (${store.id}, 'finances', ${sql.json(out as unknown as Parameters<typeof sql.json>[0])})`;
		await recordChanges(store.id, [{ area: 'finance', subject: 'New claims and chargebacks', from: null, to: `${out.guaranteeClaims.length} claim(s), ${out.chargebacks.length} chargeback(s)` }]);
	}
	return { events: out, cursors: { ...cursors, finances_posted_after: windowEnd.toISOString() } };
}

async function participations(store: MonitoredStore, token: string) {
	try {
		const list = await timed('getMarketplaceParticipations', 'GET', '/sellers/v1/marketplaceParticipations', () => fetchMarketplaceParticipations(token));
		const rows: Participation[] = list.map((p) => ({ marketplaceId: p.marketplaceId, isParticipating: p.isParticipating, hasSuspendedListings: p.hasSuspendedListings }));
		const [before] = await latestSnapshots(store.id, 'participations', 1);
		if (before) await recordChanges(store.id, diffParticipations((before.data as { items: Participation[] }).items, rows));
		await sql`INSERT INTO spapi_snapshots (store_id, kind, data) VALUES (${store.id}, 'participations', ${sql.json({ items: rows } as unknown as Parameters<typeof sql.json>[0])})`;
		const suspended = rows.filter((r) => r.hasSuspendedListings).length;
		traceStep('Marketplaces', suspended ? 'warn' : 'ok', `${rows.length} marketplace(s); ${suspended} with suspended listings.`);
		return rows;
	} catch (e) {
		traceStep('Marketplaces', 'error', describeError(e).errorMessage);
		return null;
	}
}

async function latestSpnAccountStatus(storeId: string) {
	const [row] = await sql<{ payload: Record<string, unknown>; event_time: Date | null; received_at: Date }[]>`
		SELECT payload, event_time, received_at FROM spapi_notifications
		WHERE store_id = ${storeId} AND notification_type = 'ACCOUNT_STATUS_CHANGED'
		ORDER BY COALESCE(event_time, received_at) DESC LIMIT 1
	`;
	if (!row) return null;
	const change = readAccountStatusChange(row.payload);
	if (!change) return null;
	return { ...change, eventTime: (row.event_time ?? row.received_at).toISOString() };
}

async function violationHistory(storeId: string, windowDays: number) {
	const rows = await sql<{ subject_key: string; first_seen_at: Date }[]>`
		SELECT subject_key, first_seen_at FROM spapi_issue_findings
		WHERE store_id = ${storeId} AND issue_type LIKE 'VIOLATION_%'
		  AND first_seen_at > now() - make_interval(days => ${windowDays})
	`;
	return rows
		.map((r) => {
			const i = r.subject_key.indexOf(':');
			return i > 0 ? { marketplaceId: r.subject_key.slice(0, i), category: r.subject_key.slice(i + 1), at: r.first_seen_at.toISOString() } : null;
		})
		.filter((x): x is { marketplaceId: string; category: string; at: string } => x !== null);
}

// ─── Record findings ──────────────────────────────────────────────────────

interface ActiveRow {
	id: string;
	issue_type: IssueTypeKey;
	subject_key: string;
	status: FindingStatus;
	severity: Severity;
	confidence: 'high' | 'low';
	title: string;
	summary: string | null;
	evidence: StoredFinding['evidence'];
	sfdc_case_id: string | null;
}

async function insertFinding(ctx: JobContext, storeId: string, f: DetectedFinding, items: EvidenceItem[], status: FindingStatus): Promise<string | null> {
	const [row] = await sql<{ id: string }[]>`
		INSERT INTO spapi_issue_findings (store_id, issue_type, subject_key, severity, confidence, status, title, summary, evidence, sources)
		VALUES (${storeId}, ${f.issueType}, ${f.subjectKey}, ${f.severity}, ${f.confidence}, ${status}, ${f.title.slice(0, 500)},
		        ${f.summary.slice(0, 4000)}, ${sql.json(buildEvidence(f, items) as Parameters<typeof sql.json>[0])}, ${f.sources})
		ON CONFLICT (store_id, issue_type, subject_key) WHERE status <> 'resolved' DO NOTHING
		RETURNING id
	`;
	if (row) {
		await recordIssueEvents([{
			findingId: row.id, storeId, type: 'detected', actor: ctx.actor ?? 'scan',
			after: { status, severity: f.severity, confidence: f.confidence, title: f.title, summary: f.summary },
			reason: reasonOf(f), sourceRef: sourceRefOf(f, ctx.runId)
		}]);
	}
	return row?.id ?? null;
}

async function recordFindings(ctx: JobContext, storeId: string, result: DetectionResult, comments: PendingComment[]): Promise<void> {
	const active = await sql<ActiveRow[]>`
		SELECT id, issue_type, subject_key, status, severity, confidence, title, summary, evidence, sfdc_case_id
		FROM spapi_issue_findings WHERE store_id = ${storeId} AND status <> 'resolved'
	`;
	const byKey = new Map(active.map((a) => [`${a.issue_type}|${a.subject_key}`, a]));
	const seen = new Set<string>();
	const log: Change[] = [];

	for (const f of result.findings) {
		const key = `${f.issueType}|${f.subjectKey}`;
		seen.add(key);
		const ex = byKey.get(key);
		if (!ex) {
			const status = initialStatus(f, ctx.cfg.autoCaseTypes);
			const id = await insertFinding(ctx, storeId, f, f.items, status);
			if (id) {
				ctx.bump(`findings_new_${status}`);
				log.push({ area: 'finding', subject: f.title, from: null, to: `new, ${f.severity} (${status === 'open' ? 'would open a case' : 'for review'})` });
			}
			continue;
		}
		const m = mergeFinding(
			{ id: ex.id, status: ex.status, severity: ex.severity, confidence: ex.confidence, evidence: ex.evidence, sfdcCaseId: ex.sfdc_case_id },
			f,
			ctx.cfg.autoCaseTypes
		);
		await sql`
			UPDATE spapi_issue_findings
			SET severity = ${m.severity}, confidence = ${m.confidence}, status = ${m.status}, title = ${f.title.slice(0, 500)},
			    summary = ${f.summary.slice(0, 4000)}, evidence = ${sql.json(m.evidence as Parameters<typeof sql.json>[0])},
			    sources = ${f.sources}, last_seen_at = now(), occurrences = occurrences + 1
			WHERE id = ${ex.id}
		`;
		if (m.escalated) ctx.bump('findings_escalated');
		await recordIssueEvents(
			diffIssue(
				{ severity: ex.severity, status: ex.status, summary: ex.summary },
				{ severity: m.severity, status: m.status, summary: f.summary.slice(0, 4000), newItemCount: m.newItems.length, escalated: m.escalated }
			).map((d) => ({ ...d, findingId: ex.id, storeId, actor: ctx.actor ?? 'scan', reason: reasonOf(f), sourceRef: sourceRefOf(f, ctx.runId) }))
		);
		log.push(...changed('finding', `${f.title}: severity`, ex.severity, m.severity), ...changed('finding', `${f.title}: status`, ex.status, m.status));
		if (m.newItems.length) log.push({ area: 'finding', subject: f.title, from: null, to: `${m.newItems.length} new item(s)` });
		if (m.newItems.length && ex.sfdc_case_id) {
			comments.push({ findingId: ex.id, caseId: ex.sfdc_case_id, storeId, issueType: f.issueType, kind: 'items', title: f.title, summary: f.summary, newItems: m.newItems, detected: f });
		}
	}

	// Conditions Amazon no longer reports → resolved (only for types evaluated this run).
	const evaluated = new Set(result.evaluated);
	for (const a of active) {
		const def = ISSUE_TYPE_BY_KEY.get(a.issue_type);
		if (!def || def.kind !== 'condition' || !evaluated.has(a.issue_type) || seen.has(`${a.issue_type}|${a.subject_key}`)) continue;
		await sql`UPDATE spapi_issue_findings SET status = 'resolved', resolved_at = now() WHERE id = ${a.id}`;
		await recordIssueEvents([{
			findingId: a.id, storeId, type: 'resolved', actor: ctx.actor ?? 'scan', before: { status: a.status }, after: { status: 'resolved' },
			reason: { rule: 'no_longer_reported', detail: 'The condition was checked in this run and Amazon no longer reports it.' },
			sourceRef: { jobRunId: ctx.runId ?? null }
		}]);
		ctx.bump('findings_resolved');
		log.push({ area: 'finding', subject: a.title, from: a.status, to: 'resolved' });
		if (a.sfdc_case_id) comments.push({ findingId: a.id, caseId: a.sfdc_case_id, storeId, issueType: a.issue_type, kind: 'resolved', title: a.title, summary: '', newItems: [] });
	}
	await recordChanges(storeId, log);
	traceStep('Findings', result.findings.length ? 'warn' : 'ok', `${result.findings.length} issue(s) detected in this check.`);
	for (const f of result.findings) traceStep('Findings', 'warn', `${f.severity.toUpperCase()}: ${f.title}`);
}

// ─── Per store ────────────────────────────────────────────────────────────

export async function scanStore(ctx: JobContext, store: MonitoredStore, comments: PendingComment[]): Promise<boolean> {
	const health = await ensureHealthRow(store.id);
	if (health.spapi_health === 'lost') {
		ctx.bump('stores_skipped_lost');
		traceStep('Issue scan', 'warn', 'Skipped: the connection is lost.');
		return false;
	}
	const token = await monitorAccessToken(store.id);
	if (!token) {
		ctx.bump('stores_skipped_no_token');
		return false;
	}
	const focusIds = new Set(marketplaceIdsForCodes(ctx.cfg.focusMarketplaces.join(';')));
	const marketplaceIds = marketplaceIdsForCodes(store.marketplaces).filter((id) => NA_MARKETPLACES.has(id) && focusIds.has(id));
	if (marketplaceIds.length === 0) traceStep('Marketplaces', 'warn', `Skipped: the store is not on a focus marketplace (${ctx.cfg.focusMarketplaces.join(', ')}).`);

	const rawPerf = await ensurePerformance(ctx, store, token, marketplaceIds);
	const perf = { latest: inFocus(rawPerf.latest, focusIds), previous: inFocus(rawPerf.previous, focusIds) };
	const listingIssues = await scanListings(ctx, store, token, marketplaceIds);
	const finance = await scanFinances(ctx, store, token, health.cursors ?? {});
	const parts = (await participations(store, token))?.filter((p) => focusIds.has(p.marketplaceId)) ?? null;
	const spn = await latestSpnAccountStatus(store.id);
	const history = await violationHistory(store.id, ctx.cfg.repeatWindowDays);

	const result = detectFindings({
		now: new Date(),
		spnAccountStatus: spn,
		performance: perf.latest,
		previousPerformance: perf.previous,
		listingIssues,
		participations: parts,
		financeEvents: finance.events,
		violationHistory: history,
		repeatWindowDays: ctx.cfg.repeatWindowDays
	});
	await recordFindings(ctx, store.id, result, comments);
	await enrichStoreIssues(ctx, store, token, focusIds);

	const eff = effectiveAccountStatus(spn, perf.latest);
	const scores = (perf.latest?.marketplaces ?? []).map((m) => m.ahrScore).filter((s): s is number => s !== null);
	await recordChanges(store.id, [
		...changed('account', 'Account status', health.account_status, eff.status),
		...changed('account', 'Lowest Account Health Rating', health.ahr_score, scores.length ? Math.min(...scores) : null)
	]);
	await sql`
		UPDATE store_amazon_health
		SET account_status = ${eff.status as AccountStatus | null}, account_status_at = ${eff.changedAt ? new Date(eff.changedAt) : null},
		    ahr_score = ${scores.length ? Math.min(...scores) : null},
		    ahr_status = ${perf.latest?.marketplaces.find((m) => m.ahrStatus)?.ahrStatus ?? null},
		    performance_at = ${perf.latest ? new Date(perf.latest.capturedAt) : null},
		    cursors = ${sql.json(finance.cursors)}, last_scan_at = now()
		WHERE store_id = ${store.id}
	`;
	await sql`UPDATE spapi_notifications SET processed_at = now() WHERE store_id = ${store.id} AND processed_at IS NULL`;
	return true;
}

// ─── Cases ────────────────────────────────────────────────────────────────

async function caseContext(store: MonitoredStore, f: ActiveRow & { first_seen_at: Date; last_seen_at: Date; sources: string[] }, recordTypeId: string | null, caseOrigin: string | null): Promise<CaseContext> {
	const [health] = await sql<{ spapi_health: string; spapi_checked_at: Date | null; spn_health: string; account_status: string | null; ahr_score: number | null }[]>`
		SELECT spapi_health, spapi_checked_at, spn_health, account_status, ahr_score FROM store_amazon_health WHERE store_id = ${store.id}
	`;
	const [perf] = await latestSnapshots(store.id, 'performance', 1);
	const others = await sql<{ issue_type: IssueTypeKey; title: string; status: string; sfdc_case_id: string | null }[]>`
		SELECT issue_type, title, status, sfdc_case_id FROM spapi_issue_findings
		WHERE store_id = ${store.id} AND status <> 'resolved' AND id <> ${f.id} ORDER BY last_seen_at DESC LIMIT 15
	`;
	return {
		finding: {
			id: f.id, issueType: f.issue_type, severity: f.severity, confidence: f.confidence, title: f.title,
			firstSeenAt: f.first_seen_at.toISOString(), lastSeenAt: f.last_seen_at.toISOString(), evidence: f.evidence,
			sources: f.sources as SourceKey[]
		},
		store: {
			id: store.id, name: store.name, sellerId: store.sellerId, marketplaces: store.marketplaces,
			sfdcStoreId: store.sfdcStoreId as string, sfdcAccountId: store.sfdcAccountId as string, sfdcContactId: store.sfdcContactId
		},
		health: health
			? { spapiHealth: health.spapi_health, spapiCheckedAt: health.spapi_checked_at?.toISOString() ?? null, spnHealth: health.spn_health, accountStatus: health.account_status, ahrScore: health.ahr_score }
			: null,
		performance: (perf?.data as PerformanceSnapshot) ?? null,
		otherFindings: others.map((o) => ({ issueType: o.issue_type, title: o.title, status: o.status, sfdcCaseId: o.sfdc_case_id })),
		recordTypeId,
		caseOrigin
	};
}

async function flushComments(ctx: JobContext, comments: PendingComment[]): Promise<void> {
	const itemComments = comments.filter((c) => c.kind === 'items');
	const closed = await closedCaseIds([...new Set(itemComments.map((c) => c.caseId))]);
	if (!closed.ok) return; // try again next run — the items are already stored on the finding
	for (const c of comments) {
		if (c.kind === 'items' && closed.closed.has(c.caseId) && c.detected) {
			// The case for this event stream is closed → retire the finding and start a fresh one with the new items.
			await sql`UPDATE spapi_issue_findings SET status = 'resolved', resolved_at = now() WHERE id = ${c.findingId}`;
			await recordIssueEvents([{
				findingId: c.findingId, storeId: c.storeId, type: 'resolved', actor: ctx.actor ?? 'scan', after: { status: 'resolved' },
				reason: { rule: 'case_closed_new_activity', detail: 'The Salesforce Case for this issue was closed, so the issue was retired and a new one started for the new activity.' },
				sourceRef: { jobRunId: ctx.runId ?? null }
			}]);
			await insertFinding(ctx, c.storeId, c.detected, c.newItems, initialStatus(c.detected, ctx.cfg.autoCaseTypes));
			ctx.bump('findings_restarted_after_closed_case');
			continue;
		}
		const body = c.kind === 'items' ? buildNewItemsComment(c.issueType, c.summary, c.newItems) : buildResolvedComment(c.issueType, c.title);
		const res = await addCaseComment(c.caseId, body);
		ctx.bump(res.ok ? 'case_comments_added' : 'case_comment_errors');
	}
}

async function openCases(ctx: JobContext, stores: MonitoredStore[], comments: PendingComment[]): Promise<void> {
	const storeIds = stores.map((s) => s.id);
	if (storeIds.length === 0) return;
	const open = await sql<(ActiveRow & { store_id: string; first_seen_at: Date; last_seen_at: Date; sources: string[] })[]>`
		SELECT id, store_id, issue_type, subject_key, status, severity, confidence, title, evidence, sfdc_case_id, first_seen_at, last_seen_at, sources
		FROM spapi_issue_findings
		WHERE store_id = ANY(${storeIds}::uuid[]) AND status = 'open' AND case_attempts < 5
		ORDER BY first_seen_at
	`;
	open.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);

	if (!canCreateCases(ctx.cfg)) {
		ctx.bump('cases_would_create', open.length);
		for (const f of open.slice(0, 25)) ctx.note('would_create', `${issueType(f.issue_type).label}: ${f.title}`);
		return;
	}

	// One case writer at a time across jobs (hourly scan vs. spn-drain fast path).
	const holder = await acquireLease('amazon-monitor-cases', 120_000);
	if (!holder) {
		ctx.bump('cases_deferred_lease_busy');
		return;
	}
	try {
		await createCasesLocked(ctx, stores, open, comments);
	} finally {
		await releaseLease('amazon-monitor-cases', holder).catch(() => {});
	}
}

async function createCasesLocked(
	ctx: JobContext,
	stores: MonitoredStore[],
	open: (ActiveRow & { store_id: string; first_seen_at: Date; last_seen_at: Date; sources: string[] })[],
	comments: PendingComment[]
): Promise<void> {
	const storeIds = stores.map((s) => s.id);
	await flushComments(ctx, comments);

	// Cases are opened by an admin from the SP-API Issues page unless auto-creation is switched on.
	if (!ctx.cfg.autoCreateCases) {
		ctx.bump('cases_would_create', open.length);
		for (const f of open.slice(0, 25)) ctx.note('would_create', `${issueType(f.issue_type).label}: ${f.title}`);
		return;
	}

	const daily = await sql<{ store_id: string; n: number }[]>`
		SELECT store_id, count(*)::int AS n FROM spapi_issue_findings
		WHERE store_id = ANY(${storeIds}::uuid[]) AND case_created_at > now() - interval '24 hours' GROUP BY store_id
	`;
	const perStore = new Map(daily.map((d) => [d.store_id, d.n]));
	const byId = new Map(stores.map((s) => [s.id, s]));
	const recordTypeId = await getCaseCustomRecordTypeId();
	let created = Number(ctx.stats.cases_created ?? 0);

	for (const f of open) {
		// Re-check under the lease: another writer may have handled it since the list was read.
		const [cur] = await sql<{ status: string }[]>`SELECT status FROM spapi_issue_findings WHERE id = ${f.id}`;
		if (cur?.status !== 'open') continue;
		if (created >= ctx.cfg.maxCasesPerRun) {
			ctx.bump('cases_capped_run');
			continue;
		}
		if ((perStore.get(f.store_id) ?? 0) >= ctx.cfg.maxCasesPerStorePerDay) {
			ctx.bump('cases_capped_store');
			continue;
		}
		const store = byId.get(f.store_id);
		if (!store?.sfdcStoreId || !store.sfdcAccountId) {
			await sql`UPDATE spapi_issue_findings SET case_attempts = case_attempts + 1, last_case_error = 'Store or account is not linked to Salesforce' WHERE id = ${f.id}`;
			ctx.bump('cases_skipped_unlinked');
			continue;
		}
		const label = issueType(f.issue_type).label;
		const existing = await findOpenCase(store.sfdcStoreId, label);
		if (!existing.ok) {
			// Fail closed: without the duplicate check we do not create.
			await sql`UPDATE spapi_issue_findings SET case_attempts = case_attempts + 1, last_case_error = ${existing.error.slice(0, 500)} WHERE id = ${f.id}`;
			ctx.bump('case_errors');
			continue;
		}
		if (existing.id) {
			await addCaseComment(existing.id, buildLinkedComment(f.issue_type, f.title, String(f.evidence.summary ?? ''), f.id));
			await sql`UPDATE spapi_issue_findings SET status = 'linked_existing', sfdc_case_id = ${existing.id}, last_case_error = NULL WHERE id = ${f.id}`;
			ctx.bump('cases_linked_existing');
			continue;
		}
		const payload = buildCasePayload(await caseContext(store, f, recordTypeId, ctx.cfg.caseOrigin));
		const res = await upsertCase(f.id, payload);
		if (res.ok) {
			await sql`UPDATE spapi_issue_findings SET status = 'case_created', sfdc_case_id = ${res.id}, case_created_at = now(), last_case_error = NULL WHERE id = ${f.id}`;
			perStore.set(f.store_id, (perStore.get(f.store_id) ?? 0) + 1);
			created++;
			ctx.bump('cases_created');
		} else {
			await sql`UPDATE spapi_issue_findings SET case_attempts = case_attempts + 1, last_case_error = ${res.error.slice(0, 500)} WHERE id = ${f.id}`;
			ctx.bump('case_errors');
		}
	}
}

async function pruneOldData(ctx: JobContext): Promise<void> {
	const days = ctx.cfg.snapshotRetentionDays;
	await sql`
		DELETE FROM spapi_snapshots s
		WHERE s.captured_at < now() - make_interval(days => ${days})
		  AND s.id NOT IN (
		    SELECT id FROM (
		      SELECT id, row_number() OVER (PARTITION BY store_id, kind ORDER BY captured_at DESC) AS rn FROM spapi_snapshots
		    ) ranked WHERE rn <= 2
		  )
	`;
	await sql`DELETE FROM spapi_api_usage WHERE hour < now() - interval '90 days'`;
	// Processed ones, and ones that never matched a store (kept that long for manual re-linking).
	await sql`DELETE FROM spapi_notifications WHERE (processed_at IS NOT NULL OR store_id IS NULL) AND received_at < now() - make_interval(days => ${days})`;
}

export async function issueScanJob(ctx: JobContext): Promise<JobBatchResult> {
	if (!ctx.cursor) await pruneOldData(ctx);
	const stores = await nextStoreBatch(ctx.cfg, ctx.cursor);
	const scanned: MonitoredStore[] = [];
	const comments: PendingComment[] = [];
	let attempted = 0;
	for (const store of stores) {
		if (ctx.timeLeft() <= 0) break;
		attempted++;
		try {
			if (await scanStore(ctx, store, comments)) scanned.push(store);
		} catch (e) {
			const d = describeError(e);
			ctx.bump('store_errors');
			await logError({ source: 'amazon_monitor.issue_scan', operation: 'scan_store', severity: 'warn', accountId: store.accountId, errorMessage: d.errorMessage, stack: d.stack, context: { storeId: store.id } });
		}
	}
	ctx.bump('stores_scanned', scanned.length);
	await openCases(ctx, scanned, comments);
	await refreshSyncedCases(scanned.map((s) => s.id), ctx.cfg.maxCaseUpdatesPerRun, ctx.bump, ctx.cfg);
	if (canReadCaseStatus(ctx.cfg)) await refreshCaseStatuses({ storeIds: scanned.map((s) => s.id), limit: ctx.cfg.maxCaseStatusReadsPerRun }, ctx.bump);
	return batchResult(stores, attempted, ctx.cfg.maxStoresPerRun, ctx.cursor);
}

/** Used by spn-drain to react to an account status change within minutes instead of the next hour. */
export async function scanStoresNow(ctx: JobContext, storeIds: string[]): Promise<void> {
	const ids = [...new Set(storeIds)].filter((id) => storeAllowed(ctx.cfg, id));
	if (ids.length === 0) return;
	const stores = await nextStoreBatch({ ...ctx.cfg, storeAllowlist: ids, maxStoresPerRun: ids.length }, null);
	const comments: PendingComment[] = [];
	const scanned: MonitoredStore[] = [];
	for (const store of stores) {
		if (ctx.timeLeft() <= 0) break;
		try {
			if (await scanStore(ctx, store, comments)) scanned.push(store);
		} catch (e) {
			ctx.bump('store_errors');
			await logError({ source: 'amazon_monitor.spn_drain', operation: 'scan_store_now', severity: 'warn', errorMessage: describeError(e).errorMessage, context: { storeId: store.id } });
		}
	}
	await openCases(ctx, scanned, comments);
	await refreshSyncedCases(scanned.map((s) => s.id), ctx.cfg.maxCaseUpdatesPerRun, ctx.bump, ctx.cfg);
	if (canReadCaseStatus(ctx.cfg)) await refreshCaseStatuses({ storeIds: scanned.map((s) => s.id), limit: ctx.cfg.maxCaseStatusReadsPerRun }, ctx.bump);
}
