<script lang="ts">
	/** One toast. It leaves after a few seconds of being watched, unless the pointer or focus is on it. */
	import { onMount, onDestroy } from 'svelte';
	import { dismissNotificationPopup, type NotificationItem } from '$lib/stores/notifications';
	import { isUserWatching } from '$lib/notifications/desktop';

	export let item: NotificationItem;

	const VISIBLE_MS = 8000;

	let timer: ReturnType<typeof setTimeout> | undefined;
	const dismiss = () => dismissNotificationPopup(item.id);
	const pause = () => clearTimeout(timer);
	function resume() {
		pause();
		// While the user is elsewhere it stays, so it is there when they come back.
		if (isUserWatching(document)) timer = setTimeout(dismiss, VISIBLE_MS);
	}
	onMount(resume);
	onDestroy(pause);
</script>

<svelte:window on:focus={resume} on:blur={pause} />
<svelte:document on:visibilitychange={resume} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="notif-toast" on:mouseenter={pause} on:mouseleave={resume} on:focusin={pause} on:focusout={resume}>
	<span class="notif-toast-icon" aria-hidden="true">
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
			{#if item.kind === 'file'}
				<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" /><path d="M14 3v6h6" /><path d="M12 18v-6M9 15l3-3 3 3" />
			{:else}
				<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" />
			{/if}
		</svg>
	</span>
	<a class="notif-toast-body" href={item.href} on:click={dismiss}>
		<span class="notif-toast-title">{item.title}</span>
		{#if item.preview}<span class="notif-toast-preview">{item.preview}</span>{/if}
		<span class="notif-toast-sub">{item.subtitle}</span>
	</a>
	<button type="button" class="notif-toast-x" on:click={dismiss} aria-label="Dismiss notification">✕</button>
</div>

<style>
	.notif-toast {
		pointer-events: auto;
		display: flex; align-items: flex-start; gap: 12px; padding: 12px 10px 12px 14px;
		background: var(--navy, #1b2b4b); color: white;
		border-left: 4px solid var(--orange, #f5a100); border-radius: var(--radius, 12px);
		box-shadow: var(--shadow-lg, 0 12px 32px rgba(0,0,0,.24));
		animation: notif-toast-in .22s ease-out;
	}
	@keyframes notif-toast-in { from { opacity: 0; transform: translateX(24px); } }
	@media (prefers-reduced-motion: reduce) { .notif-toast { animation: none; } }
	.notif-toast-icon {
		width: 30px; height: 30px; flex-shrink: 0; border-radius: 50%;
		display: flex; align-items: center; justify-content: center;
		background: var(--orange, #f5a100); color: var(--navy, #1b2b4b);
	}
	.notif-toast-body { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; color: inherit; text-decoration: none; }
	.notif-toast-body:hover .notif-toast-title { text-decoration: underline; }
	.notif-toast-title { font-size: 13px; font-weight: 700; overflow-wrap: anywhere; }
	.notif-toast-preview {
		font-size: 12px; line-height: 1.4; color: rgba(255,255,255,.9); overflow: hidden; overflow-wrap: anywhere;
		display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical;
	}
	.notif-toast-sub { font-size: 11px; color: rgba(255,255,255,.65); }
	.notif-toast-x {
		flex-shrink: 0; min-width: 28px; min-height: 28px; margin-top: -3px;
		background: none; border: 0; border-radius: 6px; cursor: pointer;
		color: rgba(255,255,255,.75); font-size: 13px;
	}
	.notif-toast-x:hover { background: rgba(255,255,255,.12); color: white; }
	.notif-toast-body:focus-visible, .notif-toast-x:focus-visible { outline: 2px solid var(--orange, #f5a100); outline-offset: 2px; }
</style>
