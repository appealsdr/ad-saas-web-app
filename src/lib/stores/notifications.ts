/**
 * Shared notification state for the topbar bell, the sidebar Messages badge and the
 * new-notification pop-up. One in-flight request at a time, so mounting several
 * does a single fetch.
 */
import { writable } from 'svelte/store';

export interface NotificationItem {
	id: string;
	title: string;
	subtitle: string;
	preview?: string;
	kind?: 'message' | 'file';
	href: string;
}

export interface NotificationsState {
	items: NotificationItem[];
	total: number;
	/** Unread App Messages (Account + Store + Case) — drives the Messages tab badge. */
	messages: number;
	/** Unread App Messages per level — drives the Accounts, Stores and Cases badges. */
	unread: { account: number; store: number; case: number };
	/** Items that arrived since the page was opened, each shown as a toast until dismissed. */
	popup: NotificationItem[];
	/** True only until the first load finishes; background refreshes are silent. */
	loading: boolean;
	error: boolean;
}

const POPUP_LIMIT = 4;

export const notifications = writable<NotificationsState>({
	items: [],
	total: 0,
	messages: 0,
	unread: { account: 0, store: 0, case: 0 },
	popup: [],
	loading: true,
	error: false
});

let inflight: Promise<void> | null = null;
/** Ids already known to this tab; null until the first successful load. */
let seen: Set<string> | null = null;

type ArrivalListener = (items: NotificationItem[]) => void;
const arrivalListeners = new Set<ArrivalListener>();

/** Called with the items that arrived since the last load. Returns the unsubscribe. */
export function onNotificationsArrived(listener: ArrivalListener): () => void {
	arrivalListeners.add(listener);
	return () => void arrivalListeners.delete(listener);
}

export function dismissNotificationPopup(id: string): void {
	notifications.update((s) => ({ ...s, popup: s.popup.filter((i) => i.id !== id) }));
}

async function load(): Promise<void> {
	try {
		const res = await fetch('/api/notifications');
		if (!res.ok) throw new Error('bad response');
		const data = await res.json();
		const items: NotificationItem[] = data.items ?? [];
		const known = seen;
		const arrived = known ? items.filter((i) => !known.has(i.id)) : [];
		seen = new Set([...(known ?? []), ...(data.ids ?? items.map((i) => i.id))]);
		notifications.update((s) => ({
			items,
			total: data.total ?? items.length,
			messages: data.messages ?? 0,
			unread: data.unread ?? { account: 0, store: 0, case: 0 },
			popup: arrived.length ? [...arrived, ...s.popup].slice(0, POPUP_LIMIT) : s.popup,
			loading: false,
			error: false
		}));
		if (arrived.length) for (const listener of arrivalListeners) listener(arrived);
	} catch {
		// After a successful load, a failed background refresh keeps what's on screen.
		notifications.update((s) => ({ ...s, loading: false, error: !seen }));
	}
}

/** `fresh` also waits for a request that starts after this call, not just one already running. */
export function refreshNotifications(opts: { fresh?: boolean } = {}): Promise<void> {
	if (inflight) return opts.fresh ? inflight.then(() => refreshNotifications()) : inflight;
	inflight = load().finally(() => (inflight = null));
	return inflight;
}
