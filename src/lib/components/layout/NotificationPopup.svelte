<script lang="ts">
	/** Top-right stack of toasts, one for each notification that arrives while the app is open. */
	import { notifications } from '$lib/stores/notifications';
	import NotificationToast from './NotificationToast.svelte';
</script>

<div class="notif-toast-stack" role="status" aria-live="polite">
	{#each $notifications.popup as item (item.id)}
		<NotificationToast {item} />
	{/each}
</div>

<style>
	.notif-toast-stack {
		position: fixed; top: 64px; right: 16px; z-index: 1100;
		width: 360px; max-width: calc(100vw - 32px);
		display: flex; flex-direction: column; gap: 10px;
		pointer-events: none;
	}
</style>
