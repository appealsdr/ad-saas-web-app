<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/stores';
	import Sidebar from '$components/layout/Sidebar.svelte';
	import NotificationPopup from '$components/layout/NotificationPopup.svelte';
	import { NOTIFICATION_INTERVAL_MS, startVisiblePolling, watchFocusRevalidation } from '$lib/cases/refresh';
	import { onNotificationsArrived, refreshNotifications } from '$lib/stores/notifications';
	import { initDesktopNotifications, isUserWatching, showDesktopNotifications, syncDesktopStatus } from '$lib/notifications/desktop';

	$: if (typeof window !== 'undefined') initDesktopNotifications($page.data.user?.id ?? null);

	// Keeps the bell and badge current, and pops up whatever is new.
	onMount(() => {
		const refresh = () => void refreshNotifications();
		const stopArrivals = onNotificationsArrived((items) =>
			showDesktopNotifications(items, { isAway: !isUserWatching(document), onOpen: (href) => void goto(href) })
		);
		refresh();
		// With desktop notifications on, keep checking while the tab is hidden.
		const stopPolling = startVisiblePolling({
			refresh,
			doc: document,
			intervalMs: NOTIFICATION_INTERVAL_MS,
			whileHidden: () => syncDesktopStatus() === 'on'
		});
		const stopFocus = watchFocusRevalidation({ refresh, win: window, doc: document });
		return () => {
			stopArrivals();
			stopPolling();
			stopFocus();
		};
	});
</script>

<!-- Protected app shell: sidebar + scrollable main column -->
<div class="app-shell">
	<Sidebar />
	<div class="main-content">
		<slot />
	</div>
	<NotificationPopup />
</div>

<style>
	.app-shell {
		display: flex;
		flex-direction: row;
		height: 100vh;
		overflow: hidden;
	}

	.main-content {
		flex: 1;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		height: 100vh;
	}
</style>
