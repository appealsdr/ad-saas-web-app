/**
 * Browser (desktop) notifications for items that arrive while the user is not looking at the app.
 * Opt-in: needs the browser's permission and the in-app switch. The switch is kept
 * per user, so someone else signing in on the same browser starts with it off —
 * notifications include message text.
 */
import { writable } from 'svelte/store';
import type { NotificationItem } from '$lib/stores/notifications';

export type DesktopStatus = 'unsupported' | 'blocked' | 'off' | 'on';

const ICON = '/icons/notification.png';

export const desktopStatus = writable<DesktopStatus>('unsupported');

let userId: string | null = null;

const key = () => `desktop-notifications:${userId}`;
const api = () => (typeof Notification === 'undefined' ? null : Notification);

// Storage can throw (private window, blocked site data).
function readSwitch(): boolean {
	try {
		return localStorage.getItem(key()) === 'on';
	} catch {
		return false;
	}
}
function writeSwitch(on: boolean): void {
	try {
		if (on) localStorage.setItem(key(), 'on');
		else localStorage.removeItem(key());
	} catch {
		// The choice then only lasts until the next read.
	}
}

function currentStatus(): DesktopStatus {
	const n = api();
	if (!n || !userId) return 'unsupported';
	if (n.permission === 'denied') return 'blocked';
	return n.permission === 'granted' && readSwitch() ? 'on' : 'off';
}

/** Re-reads permission and switch; both can change outside this tab. */
export function syncDesktopStatus(): DesktopStatus {
	const status = currentStatus();
	desktopStatus.set(status);
	return status;
}

export function initDesktopNotifications(id: string | null): void {
	userId = id;
	syncDesktopStatus();
}

function show(title: string, options: NotificationOptions): Notification | null {
	try {
		return new Notification(title, { icon: ICON, ...options });
	} catch {
		return null; // e.g. Android Chrome, which only allows them from a service worker
	}
}

/** Must be called from a click: browsers only show the permission prompt then. */
export async function enableDesktopNotifications(): Promise<void> {
	const n = api();
	if (!n || !userId) return;
	const permission = n.permission === 'default' ? await n.requestPermission() : n.permission;
	if (permission !== 'granted') {
		syncDesktopStatus();
		return;
	}
	if (!show('Desktop notifications are on', { tag: 'desktop-notifications-on' })) {
		desktopStatus.set('unsupported');
		return;
	}
	writeSwitch(true);
	syncDesktopStatus();
}

/** For checking the computer's own settings. False when notifications are not on or cannot be created. */
export function sendTestNotification(): boolean {
	if (syncDesktopStatus() !== 'on') return false;
	return show('Test notification', { body: 'Desktop alerts from Appeals Doctor work.', tag: `desktop-notifications-test-${Date.now()}` }) !== null;
}

export function disableDesktopNotifications(): void {
	writeSwitch(false);
	syncDesktopStatus();
}

/**
 * Whether the user is looking at the app. A window behind another app, or on a second screen,
 * stays "visible" to the browser, so focus has to be checked too.
 */
export function isUserWatching(doc: Pick<Document, 'visibilityState' | 'hasFocus'>): boolean {
	return doc.visibilityState === 'visible' && doc.hasFocus();
}

/** Shows one notification per item, only while the user is away (otherwise the in-app pop-up covers it). */
export function showDesktopNotifications(
	items: NotificationItem[],
	opts: { isAway: boolean; onOpen: (href: string) => void }
): void {
	if (syncDesktopStatus() !== 'on' || !opts.isAway) return;
	for (const item of items) {
		// The tag makes several open tabs share one notification per item.
		const shown = show(item.title, {
			body: [item.preview, item.subtitle].filter(Boolean).join('\n'),
			tag: item.id
		});
		if (!shown) continue;
		shown.onclick = () => {
			window.focus();
			shown.close();
			opts.onOpen(item.href);
		};
	}
}
