<script lang="ts">
	import { onMount } from 'svelte';
	import Sidebar from '$components/layout/Sidebar.svelte';
	import NotificationPopup from '$components/layout/NotificationPopup.svelte';
	import { NOTIFICATION_INTERVAL_MS, startVisiblePolling, watchFocusRevalidation } from '$lib/cases/refresh';
	import { refreshNotifications } from '$lib/stores/notifications';

	// Keeps the bell and badge current, and pops up whatever is new.
	onMount(() => {
		const refresh = () => void refreshNotifications();
		refresh();
		const stopPolling = startVisiblePolling({ refresh, doc: document, intervalMs: NOTIFICATION_INTERVAL_MS });
		const stopFocus = watchFocusRevalidation({ refresh, win: window, doc: document });
		return () => {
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
