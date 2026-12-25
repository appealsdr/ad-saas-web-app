/**
 * Dashboard load — assembles a single view across:
 *   - Local users / accounts / stores
 *   - Salesforce Cases (across all account stores, one SOQL)
 *   - Salesforce Case_Message__c (most recent, across all those cases)
 *   - Salesforce Case_File__c (pending only, across all those cases)
 *
 * Every Salesforce rollup is filtered by the Store → Account relationship, not by a
 * list of record Ids, so the query size does not grow with the number of cases.
 *
 * Each SF source can fail independently — the page renders with whatever is
 * available and surfaces non-fatal errors inline.
 */
import { redirect } from '@sveltejs/kit';
import { countByGroup, isClosedCase } from '$lib/cases/case-status';
import type { PageServerLoad } from './$types';
import { sql } from '$lib/server/db';
import {
	listCasesForAccount,
	listCasesForStores,
	listRecentMessagesForAccount,
	listRecentMessagesForCases,
	listRequiredFilesForAccountCases,
	listRequiredFilesForAccountStores,
	listRequiredFilesForStores,
	listRequiredFilesForCases,
	listOnboardingStatusForAccount,
	listOnboardingStatusForCases,
	getCaseSteps
} from '$lib/server/salesforce';
import { isSalesforceId } from '$lib/server/salesforce/soql';
import { listOutstandingContracts } from '$lib/server/payments/outstanding';
import { syncStripePayments } from '$lib/server/payments/reconcile';
import { sanitizeMessageHtml } from '$lib/server/sanitize';

const RECENT_CASES_LIMIT = 6;
const RECENT_COMMENTS_LIMIT = 6;
const REQUIRED_FILES_LIMIT = 8;
// Fallback only (account has no linked Salesforce account): cap on the Id-list rollups.
const CASE_SCAN_LIMIT = 200;

interface DashRequiredFile {
	id: string;
	name: string;
	shortDescription: string | null;
	acceptedFormats: string[];
	context: 'store' | 'case';
	localStoreId: string | null;
	storeName: string | null;
	caseId: string | null;
	caseNumber: string | null;
	href: string;
}

/** One row of the "Action required" block: a store or a case, with everything still owed on it. */
interface DashAction {
	key: string;
	scope: 'store' | 'case';
	title: string;
	subtitle: string | null;
	href: string;
	todos: { kind: 'file' | 'onboarding'; text: string }[];
}

interface StoreRow {
	id: string;
	name: string;
	marketplaces: string | null;
	sfdc_store_id: string | null;
	spapi_status: string;
	spn_access_granted: boolean | null;
}

function startOfMonth(): number {
	const d = new Date();
	d.setUTCDate(1);
	d.setUTCHours(0, 0, 0, 0);
	return d.getTime();
}

export const load: PageServerLoad = async ({ locals }) => {
	if (!locals.user) throw redirect(303, '/login');

	// ── Local rows ──
	const [user] = await sql<
		{ id: string; email: string; display_name: string | null; account_id: string | null }[]
	>`
		SELECT id, email, display_name, account_id
		FROM users WHERE id = ${locals.user.id} LIMIT 1
	`;
	const account = user?.account_id
		? (
				await sql<{ id: string; name: string; sfdc_account_id: string | null }[]>`
					SELECT id, name, sfdc_account_id FROM accounts WHERE id = ${user.account_id} LIMIT 1
				`
			)[0] ?? null
		: null;

	const stores = user?.account_id
		? await sql<StoreRow[]>`
				SELECT id, name, marketplaces, sfdc_store_id, spapi_status, spn_access_granted
				FROM stores WHERE account_id = ${user.account_id}
				ORDER BY created_at DESC
			`
		: [];

	const storeBySfdcId = new Map<string, { localId: string; name: string }>();
	for (const s of stores) {
		if (s.sfdc_store_id) storeBySfdcId.set(s.sfdc_store_id, { localId: s.id, name: s.name });
	}
	const sfdcStoreIds = [...storeBySfdcId.keys()];

	// ── SF rollups (parallel) ──
	const ctx = { userId: locals.user.id, accountId: user?.account_id ?? undefined };
	// Salesforce account Id comes from our own accounts row, never from the request.
	const sfdcAccountId = isSalesforceId(account?.sfdc_account_id) ? account.sfdc_account_id : null;
	const casesResult = sfdcAccountId
		? await listCasesForAccount(sfdcAccountId, ctx)
		: await listCasesForStores(sfdcStoreIds, ctx);
	const cases = casesResult.ok ? casesResult.cases : [];
	const casesError = casesResult.ok ? null : casesResult.error;
	const caseIds = cases.map((c) => c.Id);

	// Index cases by Id so we can look up store name / case number on each row.
	const caseStoreById = new Map<string, { localStoreId: string | null; storeName: string | null }>();
	const caseNumberById = new Map<string, string>();
	for (const c of cases) {
		const local = c.sfdcStoreId ? storeBySfdcId.get(c.sfdcStoreId) ?? null : null;
		caseStoreById.set(c.Id, {
			localStoreId: local?.localId ?? null,
			storeName: local?.name ?? null
		});
		caseNumberById.set(c.Id, c.CaseNumber);
	}

	// ── Comments + Required files (Required_File__c across stores AND cases) ──
	const noFiles = Promise.resolve({ ok: true as const, files: [] });
	const [commentsResult, storeFilesResult, caseFilesResult] = await Promise.all([
		sfdcAccountId
			? listRecentMessagesForAccount(sfdcAccountId, RECENT_COMMENTS_LIMIT, ctx)
			: listRecentMessagesForCases(caseIds.slice(0, CASE_SCAN_LIMIT), RECENT_COMMENTS_LIMIT, ctx),
		sfdcAccountId
			? listRequiredFilesForAccountStores(sfdcAccountId)
			: sfdcStoreIds.length
				? listRequiredFilesForStores(sfdcStoreIds)
				: noFiles,
		sfdcAccountId
			? listRequiredFilesForAccountCases(sfdcAccountId)
			: caseIds.length
				? listRequiredFilesForCases(caseIds.slice(0, CASE_SCAN_LIMIT))
				: noFiles
	]);

	// Consolidate pending (not-yet-uploaded) required files across both contexts.
	const pendingRequired: DashRequiredFile[] = [];
	let requiredTotalSlots = 0;
	let requiredUploaded = 0;
	let requiredFilesError: string | null = null;

	if (storeFilesResult.ok) {
		for (const f of storeFilesResult.files) {
			requiredTotalSlots++;
			if (f.uploaded) {
				requiredUploaded++;
				continue;
			}
			const local = storeBySfdcId.get(f.parentId) ?? null;
			pendingRequired.push({
				id: f.id,
				name: f.name,
				shortDescription: f.shortDescription,
				acceptedFormats: f.acceptedFormats,
				context: 'store',
				localStoreId: local?.localId ?? null,
				storeName: local?.name ?? null,
				caseId: null,
				caseNumber: null,
				href: local?.localId ? `/stores/${local.localId}` : '/stores'
			});
		}
	} else {
		requiredFilesError = storeFilesResult.error;
	}

	if (caseFilesResult.ok) {
		for (const f of caseFilesResult.files) {
			requiredTotalSlots++;
			if (f.uploaded) {
				requiredUploaded++;
				continue;
			}
			const loc = caseStoreById.get(f.parentId) ?? null;
			pendingRequired.push({
				id: f.id,
				name: f.name,
				shortDescription: f.shortDescription,
				acceptedFormats: f.acceptedFormats,
				context: 'case',
				localStoreId: loc?.localStoreId ?? null,
				storeName: loc?.storeName ?? null,
				caseId: f.parentId,
				caseNumber: caseNumberById.get(f.parentId) ?? null,
				href: loc?.localStoreId
					? `/stores/${loc.localStoreId}/issues/${f.parentId}`
					: '/issues'
			});
		}
	} else {
		requiredFilesError = requiredFilesError ?? caseFilesResult.error;
	}

	// ── Action required: pending files + onboarding info, grouped per store / case ──
	const openCaseIds = cases.filter((c) => !isClosedCase(c)).map((c) => c.Id);
	const onboardingStatus = sfdcAccountId
		? await listOnboardingStatusForAccount(sfdcAccountId)
		: await listOnboardingStatusForCases(openCaseIds.slice(0, CASE_SCAN_LIMIT));

	const actionMap = new Map<string, DashAction>();
	for (const f of pendingRequired) {
		const key = f.context === 'case' ? `case:${f.caseId}` : `store:${f.localStoreId ?? f.storeName}`;
		let a = actionMap.get(key);
		if (!a) {
			a =
				f.context === 'case'
					? {
							key,
							scope: 'case',
							title: `Case ${f.caseNumber ?? (f.caseId ? f.caseId.slice(0, 8) : '—')}`,
							subtitle: f.storeName,
							href: f.href,
							todos: []
						}
					: { key, scope: 'store', title: `Store: ${f.storeName ?? '—'}`, subtitle: null, href: f.href, todos: [] };
			actionMap.set(key, a);
		}
		a.todos.push({ kind: 'file', text: `Required Files: ${f.name}` });
	}
	for (const [caseId, o] of onboardingStatus) {
		if (o.provided) continue;
		const key = `case:${caseId}`;
		const loc = caseStoreById.get(caseId) ?? null;
		let a = actionMap.get(key);
		if (!a) {
			a = {
				key,
				scope: 'case',
				title: `Case ${caseNumberById.get(caseId) ?? caseId.slice(0, 8)}`,
				subtitle: loc?.storeName ?? null,
				href: loc?.localStoreId ? `/stores/${loc.localStoreId}/issues/${caseId}` : '/issues',
				todos: []
			};
			actionMap.set(key, a);
		}
		a.todos.unshift({ kind: 'onboarding', text: 'Onboarding information not provided' });
	}
	const allActions = [...actionMap.values()];
	const actions = allActions.slice(0, REQUIRED_FILES_LIMIT);
	const actionSummary = {
		todos: allActions.reduce((n, a) => n + a.todos.length, 0),
		rows: allActions.length
	};

	// ── Stats ──
	const monthStart = startOfMonth();
	const byGroup = countByGroup(cases);
	const stats = {
		totalStores: stores.length,
		connectedStores: stores.filter((s) => s.spapi_status === 'connected').length,
		spnStores: stores.filter((s) => s.spn_access_granted === true).length,
		totalCases: cases.length,
		// Every group except Closed; the parts below are subsets of it.
		openCases: cases.length - byGroup.closed,
		inProgressCases: byGroup.in_progress,
		waitingOnClientCases: byGroup.waiting_client,
		waitingOnAmazonCases: byGroup.waiting_amazon,
		closedThisMonth: cases.filter(
			(c) => isClosedCase(c) && new Date(c.LastModifiedDate).getTime() >= monthStart
		).length,
		// Total outstanding actions (pending files + missing onboarding info).
		pendingFiles: actionSummary.todos
	};

	// ── Recent issues table (newest by LastModifiedDate) ──
	const recentCasesBase = [...cases]
		.sort(
			(a, b) =>
				new Date(b.LastModifiedDate).getTime() - new Date(a.LastModifiedDate).getTime()
		)
		.slice(0, RECENT_CASES_LIMIT);
	// Outstanding documents / onboarding info for the open cases shown in the table.
	const recentSteps = await getCaseSteps(
		recentCasesBase.filter((c) => !isClosedCase(c)).map((c) => c.Id)
	);
	const recentCases = recentCasesBase
		.map((c) => ({
			Id: c.Id,
			CaseNumber: c.CaseNumber,
			Subject: c.Subject,
			recordTypeName: c.recordTypeName,
			Status: c.Status,
			isClosed: c.isClosed,
			Priority: c.Priority,
			orderId: c.orderId,
			asin: c.asin,
			LastModifiedDate: c.LastModifiedDate,
			steps: recentSteps.get(c.Id),
			...caseStoreById.get(c.Id)
		}));

	const recentComments = (commentsResult.ok ? commentsResult.messages : []).map((m) => ({
		...m,
		// Rendered with {@html} in the feed → sanitize the rich-text body here.
		body: sanitizeMessageHtml(m.body),
		...caseStoreById.get(m.caseId)
	}));
	const commentsError = commentsResult.ok ? null : commentsResult.error;

	let outstanding: Awaited<ReturnType<typeof listOutstandingContracts>> = [];
	try {
		const stripeSync = account ? await syncStripePayments(account.id) : null;
		outstanding = await listOutstandingContracts(account?.sfdc_account_id ?? null);
		for (const p of outstanding.flatMap((c) => c.payments)) p.processing = !!stripeSync?.payments.has(p.id);
	} catch {
		outstanding = []; // best-effort: never break the dashboard
	}

	return {
		outstanding,
		account: account
			? {
					id: account.id,
					name: account.name,
					sfdcAccountId: account.sfdc_account_id,
					email: user?.email ?? null,
					displayName: user?.display_name ?? user?.email ?? null
				}
			: null,
		stats,
		recentCases,
		recentComments,
		actions,
		actionSummary,
		requiredSummary: {
			pending: pendingRequired.length,
			uploaded: requiredUploaded,
			total: requiredTotalSlots
		},
		errors: {
			cases: casesError,
			comments: commentsError,
			requiredFiles: requiredFilesError
		}
	};
};
