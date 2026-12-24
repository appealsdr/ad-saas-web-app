import { describe, it, expect } from 'vitest';
import { describeCaseChange, parseCaseStatus, canReadCaseStatus } from '$lib/server/amazon_monitor/case-status';
import { parseMonitorConfig } from '$lib/server/amazon_monitor/config';

const next = (over: Partial<ReturnType<typeof parseCaseStatus>> = {}) => ({ status: 'New', closed: false, closedAt: null, owner: null, modifiedAt: null, ...over });
const none = { status: null, closed: null, owner: null };

describe('case status read-back', () => {
	it('parses a Salesforce row and tolerates gaps', () => {
		expect(parseCaseStatus({ Id: '500', Status: 'Closed', IsClosed: true, ClosedDate: '2026-12-01T10:00:00.000+0000', LastModifiedDate: '2026-12-01T10:00:00.000+0000', Owner: { Name: 'Sam T' } }))
			.toMatchObject({ status: 'Closed', closed: true, owner: 'Sam T', closedAt: '2026-12-01T10:00:00.000Z' });
		expect(parseCaseStatus({ Id: '500' })).toEqual({ status: null, closed: false, closedAt: null, owner: null, modifiedAt: null });
		expect(parseCaseStatus({ Id: '500', Status: 'New', IsClosed: false, ClosedDate: '2026-01-01T00:00:00Z' }).closedAt).toBeNull();
	});
	it('the first read is a baseline: no event for an open Case', () => {
		expect(describeCaseChange(none, next(), true)).toEqual([]);
	});
	it('a first read of an already closed Case is reported, and flagged while the issue is active', () => {
		expect(describeCaseChange(none, next({ status: 'Closed', closed: true }), true).map((e) => e.rule)).toEqual(['case_closed', 'case_closed_issue_active']);
		expect(describeCaseChange(none, next({ status: 'Closed', closed: true }), false).map((e) => e.rule)).toEqual(['case_closed']);
	});
	it('reports status changes, closing, reopening and a new owner', () => {
		const prev = { status: 'New', closed: false, owner: 'Ann' };
		expect(describeCaseChange(prev, next({ status: 'Working' }), true).map((e) => e.rule)).toEqual(['case_status_changed']);
		expect(describeCaseChange(prev, next({ status: 'Closed', closed: true }), true).map((e) => e.rule)).toEqual(['case_closed', 'case_closed_issue_active']);
		expect(describeCaseChange(prev, next({ status: 'Closed', closed: true }), false).map((e) => e.rule)).toEqual(['case_closed']);
		expect(describeCaseChange({ status: 'Closed', closed: true, owner: 'Ann' }, next({ status: 'Working', owner: 'Ann' }), true).map((e) => e.rule)).toEqual(['case_reopened']);
		expect(describeCaseChange(prev, next({ owner: 'Bob' }), true).map((e) => e.rule)).toEqual(['case_owner_changed']);
		expect(describeCaseChange(prev, next({ owner: 'Ann' }), true)).toEqual([]);
	});
	it('does not announce an owner on the first read of an owner', () => {
		expect(describeCaseChange({ status: 'New', closed: false, owner: null }, next({ owner: 'Bob' }), true)).toEqual([]);
	});
	it('is on by default, needs the monitor, and can be switched off', () => {
		expect(canReadCaseStatus(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true' }))).toBe(true);
		expect(canReadCaseStatus(parseMonitorConfig({}))).toBe(false);
		expect(canReadCaseStatus(parseMonitorConfig({ SPAPI_MONITOR_ENABLED: 'true', SPAPI_MONITOR_SYNC_CASE_STATUS: 'false' }))).toBe(false);
	});
});
