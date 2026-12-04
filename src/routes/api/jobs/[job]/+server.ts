/**
 * POST /api/jobs/<job>?cursor=<storeId>
 *
 * Trigger for the Amazon monitor's scheduled jobs:
 *   spapi-connection-check  — daily
 *   spapi-issue-scan        — hourly
 *   spn-drain               — every 5 minutes
 *
 * Auth: Bearer API key with the "jobs" scope (scripts/issue-api-key.mjs
 * "Scheduler - amazon monitor" jobs). Never give this scope to Salesforce.
 *
 * Each call does one bounded batch and returns { done, nextCursor }; the
 * scheduler driver (scripts/jobs/driver.mjs) loops until done. Nothing runs
 * unless SPAPI_MONITOR_ENABLED=true — the response says "skipped" otherwise.
 */
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireApiKey } from '$lib/server/auth/api_key';
import { JOB_NAMES, runMonitorJob, type JobName } from '$lib/server/amazon_monitor';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const POST: RequestHandler = async ({ params, url, request }) => {
	await requireApiKey(request, 'jobs');
	const job = params.job as JobName;
	if (!JOB_NAMES.includes(job)) throw error(404, `Unknown job "${params.job}".`);
	const cursor = url.searchParams.get('cursor');
	if (cursor && !UUID_RE.test(cursor)) throw error(400, 'cursor must be a store id.');
	const result = await runMonitorJob(job, cursor);
	return json(result, { status: result.status === 'failed' ? 500 : 200 });
};
