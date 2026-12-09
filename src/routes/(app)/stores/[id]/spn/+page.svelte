<script lang="ts">
	import { enhance } from '$app/forms';
	import Topbar from '$components/layout/Topbar.svelte';
	import type { PageData, ActionData } from './$types';

	export let data: PageData;
	export let form: ActionData;

	let completed = false;
	let saving = false;

	const submit = () => {
		saving = true;
		return async ({ update }: { update: () => Promise<void> }) => {
			await update();
			saving = false;
		};
	};
	const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
</script>

<svelte:head><title>Connect SPN — {data.store.name} — Appeals Doctor</title></svelte:head>

<Topbar title="Connect SPN" subtitle={data.store.name}>
	<a class="btn-sm btn-nav" href={`/stores/${data.store.id}`}>Back to store</a>
</Topbar>

<div class="content-area">
	{#if form && 'success' in form}<div class="alert alert-success" role="status">{form.success}</div>{/if}
	{#if form && 'error' in form}<div class="alert alert-error" role="alert">{form.error}</div>{/if}

	<div class="card">
		<div class="card-title">
			How to grant access
			<span class={`badge ${data.granted ? 'badge-green' : 'badge-grey'}`}>SPN · {data.granted ? 'Access granted' : 'Not granted'}</span>
		</div>
		<p class="lead">Give Appeals Doctor access to your seller account through Amazon's Service Provider Network. You do this yourself in Seller Central; the video shows each step.</p>

		<div class="video">
			{#if data.videoPath}
				<!-- svelte-ignore a11y_media_has_caption -->
				<video src={encodeURI(data.videoPath)} controls preload="metadata" playsinline></video>
			{:else}
				<div class="video-empty"><span aria-hidden="true">▶</span>The walkthrough video will appear here.</div>
			{/if}
		</div>

		<ol class="steps">
			<li>Watch the video.</li>
			<li>Press <strong>Connect SPN</strong> (bottom right) to open Amazon Seller Central, and follow the same steps for <strong>{data.store.name}</strong>.</li>
			<li>Come back to this page and confirm below.</li>
		</ol>
	</div>

	<div class="card">
		<div class="card-title">{data.granted ? 'Access confirmed' : 'Confirm access'}</div>
		{#if data.granted}
			<p class="lead">Marked as granted{data.grantedAt ? ` on ${fmt(data.grantedAt)}` : ''}{data.grantedBy ? ` by ${data.grantedBy}` : ''}.</p>
			<form method="POST" action="?/revoke" use:enhance={submit}>
				<button class="btn btn-outline btn-sm" type="submit" data-mutates disabled={saving}>Mark as not granted</button>
			</form>
		{:else}
			<form method="POST" action="?/confirm" use:enhance={submit}>
				<label class="check">
					<input type="checkbox" name="completed" bind:checked={completed} />
					<span>I completed the steps in Seller Central and Appeals Doctor now has access.</span>
				</label>
				<button class="btn btn-primary btn-sm" type="submit" data-mutates disabled={saving || !completed}>{saving ? 'Saving…' : 'Confirm access granted'}</button>
			</form>
		{/if}
	</div>

	<a class="btn btn-primary btn-lg connect" href={data.sellerUrl} target="_blank" rel="noopener noreferrer">Connect SPN ↗</a>
</div>

<style>
	.content-area { flex: 1; overflow-y: auto; padding: 22px 26px 96px; }
	.card, .alert { max-width: 860px; margin-bottom: 16px; }
	.lead { margin: 0 0 14px; font-size: 14px; color: var(--grey-text); }
	.video { aspect-ratio: 16 / 9; border-radius: 10px; overflow: hidden; background: #0f172a; }
	.video video { width: 100%; height: 100%; border: 0; display: block; }
	.video-empty { height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: #cbd5e1; font-size: 14px; }
	.video-empty span { font-size: 40px; }
	.steps { margin: 16px 0 0; padding-left: 20px; font-size: 14px; line-height: 1.9; }
	.connect { position: fixed; right: 24px; bottom: 24px; z-index: 40; box-shadow: 0 6px 20px rgba(15, 23, 42, 0.28); }
	.check { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 14px; font-size: 14px; }
</style>
