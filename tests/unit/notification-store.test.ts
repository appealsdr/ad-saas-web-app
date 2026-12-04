import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const item = (id: string) => ({ id, title: id, subtitle: '', href: '/' });
const respond = (ids: string[]) =>
	new Response(JSON.stringify({ items: ids.slice(0, 4).map(item), ids, total: ids.length }));

describe('new-notification pop-up', () => {
	let mod: typeof import('../../src/lib/stores/notifications');
	const fetchMock = vi.fn();
	const popupIds = () => get(mod.notifications).popup.map((i) => i.id);

	beforeEach(async () => {
		vi.resetModules();
		fetchMock.mockReset();
		vi.stubGlobal('fetch', fetchMock);
		mod = await import('../../src/lib/stores/notifications');
	});

	it('stays quiet on the first load, then announces only what is new', async () => {
		fetchMock.mockResolvedValueOnce(respond(['a']));
		await mod.refreshNotifications();
		expect(popupIds()).toEqual([]);
		fetchMock.mockResolvedValueOnce(respond(['b', 'a']));
		await mod.refreshNotifications();
		expect(popupIds()).toEqual(['b']);
		mod.dismissNotificationPopup('b');
		fetchMock.mockResolvedValueOnce(respond(['b', 'a']));
		await mod.refreshNotifications();
		expect(popupIds()).toEqual([]);
	});
	it('dismisses one toast at a time', async () => {
		fetchMock.mockResolvedValueOnce(respond([]));
		await mod.refreshNotifications();
		fetchMock.mockResolvedValueOnce(respond(['b', 'a']));
		await mod.refreshNotifications();
		mod.dismissNotificationPopup('b');
		expect(popupIds()).toEqual(['a']);
	});
	it('does not announce an older item that moves into the visible list', async () => {
		fetchMock.mockResolvedValueOnce(respond(['a', 'b', 'c', 'd', 'e']));
		await mod.refreshNotifications();
		fetchMock.mockResolvedValueOnce(respond(['b', 'c', 'd', 'e']));
		await mod.refreshNotifications();
		expect(popupIds()).toEqual([]);
	});
	it('keeps the loaded list when a background refresh fails', async () => {
		fetchMock.mockResolvedValueOnce(respond(['a']));
		await mod.refreshNotifications();
		fetchMock.mockRejectedValueOnce(new Error('offline'));
		await mod.refreshNotifications();
		expect(get(mod.notifications)).toMatchObject({ total: 1, error: false, loading: false });
	});
	it('a fresh refresh runs again after the one already in flight', async () => {
		fetchMock.mockImplementation(async () => respond(['a']));
		await Promise.all([mod.refreshNotifications(), mod.refreshNotifications({ fresh: true })]);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

describe('arrival listeners', () => {
	it('hear only new items, until they unsubscribe', async () => {
		vi.resetModules();
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const mod = await import('../../src/lib/stores/notifications');
		const heard: string[][] = [];
		const stop = mod.onNotificationsArrived((items) => heard.push(items.map((i) => i.id)));
		for (const ids of [['a'], ['b', 'a'], ['b', 'a']]) {
			fetchMock.mockResolvedValueOnce(respond(ids));
			await mod.refreshNotifications();
		}
		stop();
		fetchMock.mockResolvedValueOnce(respond(['c']));
		await mod.refreshNotifications();
		expect(heard).toEqual([['b']]);
	});
});
