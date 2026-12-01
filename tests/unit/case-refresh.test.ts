import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRefresher, startVisiblePolling, watchCaseVersion, watchFocusRevalidation, ISSUES_DEPENDENCY, CASE_DEPENDENCY } from '../../src/lib/cases/refresh';

const deps = (over: Partial<Parameters<typeof createRefresher>[0]> = {}) => {
	const invalidate = vi.fn(async (_dep: string) => {});
	return {
		isNavigating: () => false,
		isReachable: async () => true,
		wait: async () => {},
		...over,
		invalidate
	};
};

describe('createRefresher', () => {
	it('invalidates only the requested dependencies', async () => {
		const d = deps();
		await createRefresher(d)(ISSUES_DEPENDENCY);
		expect(d.invalidate.mock.calls).toEqual([['app:issues']]);
	});
	it('coalesces requests made together', async () => {
		const d = deps();
		const refresh = createRefresher(d);
		await Promise.all([refresh(ISSUES_DEPENDENCY), refresh(CASE_DEPENDENCY, ISSUES_DEPENDENCY)]);
		expect(d.invalidate.mock.calls.flat().sort()).toEqual(['app:case', 'app:issues']);
	});
	it('waits for a navigation to finish so it is not cancelled', async () => {
		let navigating = true;
		const d = deps({ isNavigating: () => navigating, wait: vi.fn(async () => void (navigating = false)) });
		await createRefresher(d)(ISSUES_DEPENDENCY);
		expect(d.wait).toHaveBeenCalled();
		expect(d.invalidate).toHaveBeenCalledTimes(1);
	});
	it('does nothing while the server is unreachable, and works again afterwards', async () => {
		let up = false;
		const d = deps({ isReachable: async () => up });
		const refresh = createRefresher(d);
		await refresh(ISSUES_DEPENDENCY);
		expect(d.invalidate).not.toHaveBeenCalled();
		up = true;
		await refresh(ISSUES_DEPENDENCY);
		expect(d.invalidate).toHaveBeenCalledTimes(1);
	});
	it('never rejects when a refresh fails (a successful action must still show its result)', async () => {
		const refresh = createRefresher({ ...deps(), invalidate: async () => { throw new Error('boom'); } });
		await expect(refresh(ISSUES_DEPENDENCY)).resolves.toBeUndefined();
	});
});

function fakeDom() {
	const win = new EventTarget();
	const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
	const show = (state: 'visible' | 'hidden') => {
		doc.visibilityState = state;
		doc.dispatchEvent(new Event('visibilitychange'));
	};
	return { win, doc, show };
}

describe('revalidation triggers', () => {
	afterEach(() => vi.useRealTimers());

	it('polls every 30 seconds only while visible, and cleans up', () => {
		vi.useFakeTimers();
		const { doc, show } = fakeDom();
		const refresh = vi.fn();
		const stop = startVisiblePolling({ refresh, doc });
		vi.advanceTimersByTime(29_999);
		expect(refresh).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(refresh).toHaveBeenCalledTimes(1);
		show('hidden');
		vi.advanceTimersByTime(120_000);
		expect(refresh).toHaveBeenCalledTimes(1);
		show('visible');
		vi.advanceTimersByTime(30_000);
		expect(refresh).toHaveBeenCalledTimes(2);
		stop();
		show('visible');
		vi.advanceTimersByTime(120_000);
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});
	it('does not start a timer in a hidden tab', () => {
		vi.useFakeTimers();
		const { doc } = fakeDom();
		doc.visibilityState = 'hidden';
		const stop = startVisiblePolling({ refresh: vi.fn(), doc });
		expect(vi.getTimerCount()).toBe(0);
		stop();
	});
	it('refreshes on focus and on becoming visible, deduplicating the pair', () => {
		const { win, doc, show } = fakeDom();
		const refresh = vi.fn();
		let t = 0;
		const stop = watchFocusRevalidation({ refresh, win, doc, now: () => t });
		show('visible');
		win.dispatchEvent(new Event('focus'));
		expect(refresh).toHaveBeenCalledTimes(1);
		t = 5000;
		show('hidden');
		expect(refresh).toHaveBeenCalledTimes(1);
		win.dispatchEvent(new Event('focus'));
		expect(refresh).toHaveBeenCalledTimes(1); // hidden: nothing to refresh
		show('visible');
		expect(refresh).toHaveBeenCalledTimes(2);
		stop();
		t = 20_000;
		win.dispatchEvent(new Event('focus'));
		expect(refresh).toHaveBeenCalledTimes(2);
	});
});

describe('watchCaseVersion', () => {
	afterEach(() => vi.useRealTimers());

	const setup = (shown: string | null) => {
		vi.useFakeTimers();
		const dom = fakeDom();
		const state = { shown, server: 'v1' as string | null };
		const onChange = vi.fn(async () => void (state.shown = state.server));
		const stop = watchCaseVersion({
			fetchVersion: async () => state.server,
			shownVersion: () => state.shown,
			onChange,
			win: dom.win,
			doc: dom.doc,
			intervalMs: 1000
		});
		return { ...dom, state, onChange, stop };
	};

	it('reloads only when the server version differs from the one on screen', async () => {
		const w = setup('v1');
		await vi.advanceTimersByTimeAsync(3000);
		expect(w.onChange).not.toHaveBeenCalled();
		w.state.server = 'v2';
		await vi.advanceTimersByTimeAsync(3000);
		expect(w.onChange).toHaveBeenCalledTimes(1);
		w.stop();
	});
	it('uses the first check as the baseline when the shown version is unknown', async () => {
		const w = setup(null);
		w.onChange.mockImplementation(async () => {});
		await vi.advanceTimersByTimeAsync(2000);
		expect(w.onChange).not.toHaveBeenCalled();
		w.state.server = 'v2';
		await vi.advanceTimersByTimeAsync(3000);
		expect(w.onChange).toHaveBeenCalledTimes(1);
		w.stop();
	});
	it('ignores failed checks, and does nothing while hidden or after stopping', async () => {
		const w = setup('v1');
		w.state.server = null;
		await vi.advanceTimersByTimeAsync(2000);
		w.show('hidden');
		w.state.server = 'v2';
		await vi.advanceTimersByTimeAsync(3000);
		expect(w.onChange).not.toHaveBeenCalled();
		w.stop();
		w.show('visible');
		await vi.advanceTimersByTimeAsync(3000);
		expect(w.onChange).not.toHaveBeenCalled();
	});
});
