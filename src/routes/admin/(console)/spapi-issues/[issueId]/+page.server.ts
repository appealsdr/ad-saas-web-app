import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { requireStaff } from '$lib/server/admin/guard';
import { isMissingIssueSchema, issueDetail } from '$lib/server/amazon_monitor/issue-admin';

export const load: PageServerLoad = async (event) => {
	requireStaff(event, 'accounts.read');
	try {
		const detail = await issueDetail(event.params.issueId);
		if (!detail) throw error(404, 'Issue not found.');
		return { detail };
	} catch (e) {
		if (isMissingIssueSchema(e)) throw error(409, 'Apply database migration 054_spapi_issue_events.sql first.');
		throw e;
	}
};
