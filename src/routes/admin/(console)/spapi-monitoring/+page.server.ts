import type { PageServerLoad } from './$types';
import { requireStaff } from '$lib/server/admin/guard';
import { isMissingIssueSchema, monitoringData } from '$lib/server/amazon_monitor/monitoring-admin';
import { monitorSwitches } from '$lib/server/amazon_monitor/admin-view';
import { getMonitorConfig } from '$lib/server/amazon_monitor/config';

// Read-only, admin console only. Viewers may read, as on the other SP-API pages.
export const load: PageServerLoad = async (event) => {
	requireStaff(event, 'accounts.read');
	const cfg = getMonitorConfig();
	const base = { switches: monitorSwitches(), focus: cfg.focusMarketplaces, enrichment: cfg.enrichIssues, caseStatusRead: cfg.syncCaseStatus };
	try {
		return { ...base, ready: true as const, m: await monitoringData() };
	} catch (e) {
		if (!isMissingIssueSchema(e)) throw e;
		return { ...base, ready: false as const, m: null };
	}
};
