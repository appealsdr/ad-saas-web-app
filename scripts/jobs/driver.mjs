// Scheduler-side driver for the Amazon monitor jobs (docs/spapi-investigation.md §6).
//
// App Runner limits a request to 120s, so every job call does one bounded
// batch and returns { done, nextCursor }. This driver loops until done.
//
// Runs as an AWS Lambda (EventBridge Scheduler target) — export `handler` —
// or from a shell / GitHub Actions:
//
//   APP_BASE_URL=https://app.example.com JOBS_API_KEY=sfdc_xxx node scripts/jobs/driver.mjs spapi-issue-scan
//
// Lambda event: { "job": "spapi-issue-scan" }. Env: APP_BASE_URL, JOBS_API_KEY.
// No dependencies (Node 20+ fetch).

const JOBS = new Set(['spapi-connection-check', 'spapi-issue-scan', 'spn-drain']);
const MAX_CALLS = 200;          // hard stop: 200 batches × 25 stores = 5,000 stores per run
const CALL_TIMEOUT_MS = 115_000; // just under App Runner's 120s request cap

/**
 * @param {string} job
 * @param {{ baseUrl?: string, apiKey?: string, log?: (line: string) => void }} [opts]
 */
export async function runDriver(job, { baseUrl, apiKey, log = console.log } = {}) {
	if (!JOBS.has(job)) throw new Error(`Unknown job "${job}"`);
	if (!baseUrl || !apiKey) throw new Error('APP_BASE_URL and JOBS_API_KEY are required');
	let cursor = null;
	const batches = [];
	for (let i = 0; i < MAX_CALLS; i++) {
		const url = new URL(`/api/jobs/${job}`, baseUrl);
		if (cursor) url.searchParams.set('cursor', cursor);
		const res = await fetch(url, {
			method: 'POST',
			headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
			body: '{}',
			signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
		});
		const body = await res.json().catch(() => ({ status: 'failed', reason: `HTTP ${res.status}` }));
		batches.push({ status: body.status, runId: body.runId, stats: body.stats, reason: body.reason });
		log(JSON.stringify({ job, batch: i, httpStatus: res.status, status: body.status, reason: body.reason, nextCursor: body.nextCursor, stats: body.stats }));
		if (!res.ok || body.status !== 'succeeded' || body.done) break;
		if (!body.nextCursor || body.nextCursor === cursor) break; // no progress → stop, never spin
		cursor = body.nextCursor;
	}
	const failed = batches.some((b) => b.status === 'failed');
	return { job, batches: batches.length, failed, last: batches.at(-1) };
}

// AWS Lambda entry point
/** @param {{ job?: string } | undefined} event */
export async function handler(event) {
	const result = await runDriver(event?.job ?? '', { baseUrl: process.env.APP_BASE_URL, apiKey: process.env.JOBS_API_KEY });
	if (result.failed) throw new Error(`Job ${result.job} failed: ${result.last?.reason ?? 'see logs'}`); // surfaces in Lambda errors → CloudWatch alarm
	return result;
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
	runDriver(process.argv[2], { baseUrl: process.env.APP_BASE_URL, apiKey: process.env.JOBS_API_KEY })
		.then((r) => process.exit(r.failed ? 1 : 0))
		.catch((e) => {
			console.error(e.message);
			process.exit(1);
		});
}
