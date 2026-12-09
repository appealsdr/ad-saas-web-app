<script lang="ts">
	/** Dialog that walks the user through allowing desktop notifications. */
	import { createEventDispatcher, onMount } from 'svelte';
	import { desktopStatus, sendTestNotification, syncDesktopStatus } from '$lib/notifications/desktop';
	import { HELP_GUIDES, detectPlatform, type HelpPlatform } from '$lib/notifications/help';

	const dispatch = createEventDispatcher<{ close: void }>();

	let dialog: HTMLDialogElement;
	let platform: HelpPlatform = 'chrome-mac';
	let tested = false;

	$: guide = HELP_GUIDES.find((g) => g.id === platform) ?? HELP_GUIDES[0];

	onMount(() => {
		platform = detectPlatform(navigator.userAgent);
		dialog.showModal();
	});

	function test() {
		tested = sendTestNotification();
	}
</script>

<!-- The permission can be changed in the browser's own settings while this is open. -->
<svelte:window on:focus={syncDesktopStatus} />

<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} aria-labelledby="notif-help-title" on:close={() => dispatch('close')} on:click={(e) => e.target === dialog && dialog.close()}>
	<div class="body">
		<div class="head">
			<h2 id="notif-help-title">Turn on desktop notifications</h2>
			<button type="button" class="x" aria-label="Close" on:click={() => dialog.close()}>✕</button>
		</div>

		<p class="status" class:ok={$desktopStatus === 'on'} class:bad={$desktopStatus === 'blocked'} role="status">
			{#if $desktopStatus === 'on'}
				Allowed in your browser. If you see no alert, check your computer's settings below.
			{:else if $desktopStatus === 'blocked'}
				Your browser is blocking notifications for this site. Follow the steps below.
			{:else}
				Waiting for you to allow notifications in your browser.
			{/if}
		</p>

		<div class="tabs" role="tablist">
			{#each HELP_GUIDES as g (g.id)}
				<button type="button" role="tab" aria-selected={g.id === platform} class:active={g.id === platform} on:click={() => (platform = g.id)}>{g.label}</button>
			{/each}
		</div>

		{#each guide.sections as section (section.title)}
			<h3>{section.title}</h3>
			<ol>
				{#each section.steps as step}<li>{step}</li>{/each}
			</ol>
		{/each}

		<p class="note">Keep Appeals Doctor open in a tab: alerts stop when it is closed. Not available on phones and tablets.</p>

		<div class="actions">
			{#if tested}<span class="sent">Test sent. No pop-up? Check your computer's settings.</span>{/if}
			<button type="button" class="btn btn-outline btn-sm" disabled={$desktopStatus !== 'on'} on:click={test}>Send test notification</button>
			<button type="button" class="btn btn-primary btn-sm" on:click={() => dialog.close()}>Done</button>
		</div>
	</div>
</dialog>

<style>
	dialog { margin: auto; width: 520px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px); border: 0; border-radius: var(--radius); box-shadow: var(--shadow-xl); color: var(--navy); text-align: left; }
	dialog::backdrop { background: rgba(15, 23, 42, .55); }
	.body { padding: 22px; }
	.head { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
	h2 { font-size: 18px; }
	h3 { font-size: 13px; margin: 14px 0 4px; }
	ol { padding-left: 20px; font-size: 13px; line-height: 1.7; }
	.x { background: none; border: 0; color: var(--grey-text); font-size: 15px; min-width: 28px; min-height: 28px; }
	.status { margin: 12px 0; padding: 10px 12px; border-radius: var(--radius-sm); font-size: 12px; background: var(--orange-lt); }
	.status.ok { background: var(--green-lt); }
	.status.bad { background: var(--red-lt); }
	.tabs { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--grey-line); }
	.tabs button { background: none; border: 0; border-bottom: 3px solid transparent; padding: 8px 10px; font-size: 13px; font-weight: 600; color: var(--grey-text); }
	.tabs button.active { color: var(--navy); border-bottom-color: var(--orange); }
	.note { margin-top: 14px; font-size: 12px; color: var(--grey-text); }
	.actions { display: flex; justify-content: flex-end; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
	.sent { flex: 1; font-size: 12px; color: var(--grey-text); }
</style>
