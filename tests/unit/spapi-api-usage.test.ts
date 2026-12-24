import { describe, it, expect } from 'vitest';
import { statusClass, traceCall, pendingApiUsage } from '$lib/server/amazon_monitor/trace';
import { JOB_EXPECTED_MINUTES, LATE_AFTER_INTERVALS } from '$lib/server/amazon_monitor/monitoring-admin';
import { JOB_NAMES } from '$lib/server/amazon_monitor/jobs';

describe('api usage counting', () => {
	it('sorts HTTP outcomes into the classes the page shows', () => {
		expect([200, 204, 301].map(statusClass)).toEqual(['2xx', '2xx', '2xx']);
		expect(statusClass(429)).toBe('429');
		expect([401, 403].map(statusClass)).toEqual(['auth', 'auth']);
		expect([400, 404, 409].map(statusClass)).toEqual(['4xx', '4xx', '4xx']);
		expect([500, 503].map(statusClass)).toEqual(['5xx', '5xx']);
		expect(statusClass(null)).toBe('network');
	});
	it('counts a call even when no run is recording', () => {
		const before = pendingApiUsage();
		traceCall({ operation: 'unit.test.operation', method: 'GET', path: '/x', status: 200, ms: 5, error: null });
		expect(pendingApiUsage()).toBeGreaterThanOrEqual(before);
		expect(pendingApiUsage()).toBeGreaterThan(0);
	});
	it('knows how often every job should run', () => {
		for (const j of JOB_NAMES) expect(JOB_EXPECTED_MINUTES[j]).toBeGreaterThan(0);
		expect(LATE_AFTER_INTERVALS).toBeGreaterThanOrEqual(2);
	});
});
