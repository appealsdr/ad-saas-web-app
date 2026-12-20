import { refreshCaseStatuses } from '$lib/server/amazon_monitor/case-status';
import { error, fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { auditActor, clientIp, isUuid, requireStaff } from '$lib/server/admin/guard';
import { recordAudit } from '$lib/server/admin/audit';
import { isMissingIssueSchema, issueDetail } from '$lib/server/amazon_monitor/issue-admin';
import { adminSyncBlockedReason, canUpdateSyncedCases, getMonitorConfig } from '$lib/server/amazon_monitor/config';
import { previewIssueSync, refreshSyncedCase, setIssueSuppressed, syncIssueToCase } from '$lib/server/amazon_monitor/issue-sync';
import { roleHas } from '$lib/server/admin/permissions';

export const load: PageServerLoad = async (event) => {
	const staff = requireStaff(event, 'accounts.read');
	try {
		const detail = await issueDetail(event.params.issueId);
		if (!detail) throw error(404, 'Issue not found.');
		const cfg = getMonitorConfig();
		// Previewing sends nothing, so anyone who can read may look at what would be sent.
		const preview = event.url.searchParams.get('preview') === '1' ? await previewIssueSync(detail.issue.id, cfg) : null;
		return { detail, preview, sync: { blocked: adminSyncBlockedReason(cfg), canAct: roleHas(staff.role, 'accounts.update'), updatesOn: cfg.syncCaseUpdates } };
	} catch (e) {
		if (isMissingIssueSchema(e)) throw error(409, 'Apply database migrations 054 and 055 first.');
		throw e;
	}
};

async function audited(event: Parameters<Actions[string]>[0], action: string, run: (id: string, actor: string) => Promise<{ ok: boolean; error?: string }>) {
	// Anything that writes to Salesforce needs a fresh MFA check; hiding a button is not authorization.
	const staff = requireStaff(event, 'accounts.update', { freshMfa: true });
	const id = event.params.issueId;
	if (!isUuid(id)) return fail(400, { error: 'Invalid issue.' });
	const actor = auditActor(staff);
	let result: { ok: boolean; error?: string };
	try {
		result = await run(id, `admin:${actor.ref}`);
	} catch {
		result = { ok: false, error: 'The action could not be completed. See the logs for details.' };
	}
	await recordAudit(
		{ actor, ip: clientIp(event), action, targetType: 'spapi_issue', targetId: id, outcome: result.ok ? 'success' : 'failure' },
		undefined,
		{ bestEffort: true }
	);
	return result.ok ? { done: action } : fail(409, { error: result.error ?? 'Failed.' });
}

export const actions: Actions = {
	/** Create the Salesforce Case (or link the open one). Blocked unless every monitor switch allows it. */
	sync: (event) => audited(event, 'spapi.issue.sync', async (id, actor) => {
		const r = await syncIssueToCase(id, actor);
		return r.ok ? { ok: true } : { ok: false, error: r.error };
	}),
	/** Push the latest information to the Case now instead of waiting for the next scan. */
	refresh: (event) => audited(event, 'spapi.issue.refresh', async (id, actor) => {
		if (!canUpdateSyncedCases(getMonitorConfig())) return { ok: false, error: 'Case updates are switched off (dry run, customer-facing mode or SPAPI_MONITOR_SYNC_CASE_UPDATES).' };
		const out = await refreshSyncedCase(id, actor);
		return out === 'error' || out === 'skipped_no_case' ? { ok: false, error: out === 'error' ? 'Salesforce rejected the update. See the issue history.' : 'This issue was not synced by an admin.' } : { ok: true };
	}),
	/** Read the Case back from Salesforce now (read only). */
	status: (event) => audited(event, 'spapi.issue.status', async (id, actor) => {
		const r = await refreshCaseStatuses({ onlyIds: [id], limit: 1, actor });
		return r.errors ? { ok: false, error: 'The Case could not be read. See the issue page for the reason.' } : { ok: true };
	}),
	suppress: (event) => audited(event, 'spapi.issue.suppress', (id, actor) => setIssueSuppressed(id, actor, true)),
	restore: (event) => audited(event, 'spapi.issue.restore', (id, actor) => setIssueSuppressed(id, actor, false))
};
