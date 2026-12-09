import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';
import { startVisiblePolling } from '../../src/lib/cases/refresh';

class FakeNotification {
	static permission: NotificationPermission = 'default';
	static answer: NotificationPermission = 'granted';
	static shown: FakeNotification[] = [];
	static async requestPermission() {
		return (FakeNotification.permission = FakeNotification.answer);
	}
	onclick: (() => void) | null = null;
	close = vi.fn();
	constructor(
		public title: string,
		public options: NotificationOptions
	) {
		FakeNotification.shown.push(this);
	}
}

const item = { id: 'm1', title: 'New message from Sam', preview: 'Please send the invoice', subtitle: 'Case 1', href: '/issues' };

describe('desktop notifications', () => {
	let mod: typeof import('../../src/lib/notifications/desktop');
	const saved = new Map<string, string>();
	const focus = vi.fn();
	const onOpen = vi.fn();
	const status = () => get(mod.desktopStatus);
	const arrive = (isAway = true) => {
		FakeNotification.shown = [];
		mod.showDesktopNotifications([item], { isAway, onOpen });
		return FakeNotification.shown;
	};

	beforeEach(async () => {
		vi.resetModules();
		saved.clear();
		FakeNotification.permission = 'default';
		FakeNotification.answer = 'granted';
		FakeNotification.shown = [];
		vi.stubGlobal('Notification', FakeNotification);
		vi.stubGlobal('window', { focus });
		vi.stubGlobal('localStorage', {
			getItem: (k: string) => saved.get(k) ?? null,
			setItem: (k: string, v: string) => saved.set(k, v),
			removeItem: (k: string) => saved.delete(k)
		});
		mod = await import('../../src/lib/notifications/desktop');
		mod.initDesktopNotifications('user-1');
	});
	afterEach(() => vi.unstubAllGlobals());

	it('is silent until the user turns it on', () => {
		expect(status()).toBe('off');
		FakeNotification.permission = 'granted';
		expect(arrive()).toEqual([]);
	});
	it('shows the message text to a user who is away and opens the item on click', async () => {
		await mod.enableDesktopNotifications();
		const [n] = arrive();
		expect(n.title).toBe('New message from Sam');
		expect(n.options).toMatchObject({ body: 'Please send the invoice\nCase 1', tag: 'm1' });
		n.onclick!();
		expect(focus).toHaveBeenCalled();
		expect(onOpen).toHaveBeenCalledWith('/issues');
	});
	it('leaves a watched tab to the in-app pop-up', async () => {
		await mod.enableDesktopNotifications();
		expect(arrive(false)).toEqual([]);
	});
	it('sends a test notification only while on', async () => {
		FakeNotification.shown = [];
		expect(mod.sendTestNotification()).toBe(false);
		await mod.enableDesktopNotifications();
		expect(mod.sendTestNotification()).toBe(true);
		expect(FakeNotification.shown.at(-1)?.title).toBe('Test notification');
	});
	it('can be turned off again', async () => {
		await mod.enableDesktopNotifications();
		mod.disableDesktopNotifications();
		expect(status()).toBe('off');
		expect(arrive()).toEqual([]);
	});
	it('reports a refused permission as blocked', async () => {
		FakeNotification.answer = 'denied';
		await mod.enableDesktopNotifications();
		expect(status()).toBe('blocked');
		expect(arrive()).toEqual([]);
	});
	it('does not carry over to another user on the same browser', async () => {
		await mod.enableDesktopNotifications();
		mod.initDesktopNotifications('user-2');
		expect(status()).toBe('off');
		expect(arrive()).toEqual([]);
	});
	it('is unsupported where the browser cannot create notifications', async () => {
		FakeNotification.permission = 'granted';
		vi.stubGlobal('Notification', Object.assign(function () { throw new TypeError('Illegal constructor'); }, { permission: 'granted' }));
		await mod.enableDesktopNotifications();
		expect(status()).toBe('unsupported');
	});
});

describe('whether the user is watching', () => {
	it('needs the tab to be visible and the window focused', async () => {
		const { isUserWatching } = await import('../../src/lib/notifications/desktop');
		const watching = (visibilityState: DocumentVisibilityState, focused: boolean) =>
			isUserWatching({ visibilityState, hasFocus: () => focused });
		expect(watching('visible', true)).toBe(true);
		expect(watching('visible', false)).toBe(false); // behind another app or on a second screen
		expect(watching('hidden', false)).toBe(false);
	});
});

describe('setup help', () => {
	it('opens the guide that matches the browser and computer', async () => {
		const { detectPlatform } = await import('../../src/lib/notifications/help');
		const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ';
		expect(detectPlatform(`${mac}Version/18.0 Safari/605.1.15`)).toBe('safari-mac');
		expect(detectPlatform(`${mac}Chrome/140.0 Safari/537.36`)).toBe('chrome-mac');
		expect(detectPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Safari/537.36')).toBe('chrome-windows');
	});
});

describe('polling while hidden', () => {
	afterEach(() => vi.useRealTimers());
	const run = (keep: boolean) => {
		vi.useFakeTimers();
		const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
		const refresh = vi.fn();
		const stop = startVisiblePolling({ refresh, doc, intervalMs: 10, whileHidden: () => keep });
		doc.visibilityState = 'hidden';
		doc.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(30);
		stop();
		return refresh.mock.calls.length;
	};
	it('continues only when asked to', () => {
		expect(run(true)).toBe(3);
		expect(run(false)).toBe(0);
	});
});
