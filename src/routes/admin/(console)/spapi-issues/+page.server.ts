import type { PageServerLoad } from './$types';
import { requireStaff } from '$lib/server/admin/guard';
import { isMissingIssueSchema, issueOverview, issueTypeOptions, listIssues, parseIssueFilters, ISSUE_SEVERITIES, ISSUE_STATUSES } from '$lib/server/amazon_monitor/issue-admin';
import { monitorSwitches } from '$lib/server/amazon_monitor/admin-view';
import { getMonitorConfig } from '$lib/server/amazon_monitor/config';

// Read-only, admin console only. Viewers may read, as on the account SP-API tab.
export const load: PageServerLoad = async (event) => {
	requireStaff(event, 'accounts.read');
	const filters = parseIssueFilters(event.url.searchParams);
	const base = {
		filters, switches: monitorSwitches(), focus: getMonitorConfig().focusMarketplaces,
		options: { types: issueTypeOptions(), statuses: [...ISSUE_STATUSES], severities: [...ISSUE_SEVERITIES] }
	};
	try {
		const [overview, list] = await Promise.all([issueOverview(), listIssues(filters)]);
		return { ...base, ready: true as const, overview, rows: list.rows, hasMore: list.hasMore };
	} catch (e) {
		if (!isMissingIssueSchema(e)) throw e;
		return { ...base, ready: false as const, overview: null, rows: [], hasMore: false };
	}
};
