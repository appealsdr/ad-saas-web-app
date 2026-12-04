import { describe, it, expect, vi, afterEach } from 'vitest';
import { runDriver } from '../../scripts/jobs/driver.mjs';

afterEach(() => vi.unstubAllGlobals());

function stubResponses(bodies: object[]) {
	const calls: string[] = [];
	vi.stubGlobal('fetch', vi.fn(async (url: URL) => {
		calls.push(url.toString());
		const body = bodies[Math.min(calls.length - 1, bodies.length - 1)];
		return new Response(JSON.stringify(body), { status: (body as { status: string }).status === 'failed' ? 500 : 200 });
	}));
	return calls;
}

const opts = { baseUrl: 'https://app.test', apiKey: 'k', log: () => {} };

describe('job driver', () => {
	it('follows the cursor until done', async () => {
		const calls = stubResponses([
			{ status: 'succeeded', done: false, nextCursor: '00000000-0000-0000-0000-000000000001' },
			{ status: 'succeeded', done: true, nextCursor: null }
		]);
		const r = await runDriver('spapi-issue-scan', opts);
		expect(r).toMatchObject({ batches: 2, failed: false });
		expect(calls[1]).toContain('cursor=00000000-0000-0000-0000-000000000001');
	});
	it('stops on no progress, on skipped and on failure', async () => {
		stubResponses([{ status: 'succeeded', done: false, nextCursor: null }]);
		expect((await runDriver('spn-drain', opts)).batches).toBe(1);
		stubResponses([{ status: 'skipped', done: true, reason: 'SPAPI_MONITOR_ENABLED is off' }]);
		expect((await runDriver('spn-drain', opts)).failed).toBe(false);
		stubResponses([{ status: 'failed', done: true, reason: 'boom' }]);
		expect((await runDriver('spapi-connection-check', opts)).failed).toBe(true);
	});
	it('refuses unknown jobs and missing config', async () => {
		await expect(runDriver('drop-tables', opts)).rejects.toThrow(/Unknown job/);
		await expect(runDriver('spn-drain', { log: () => {} })).rejects.toThrow(/required/);
	});
});
