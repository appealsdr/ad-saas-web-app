<script lang="ts">
	import Topbar from '$components/layout/Topbar.svelte';
	import { formatDay, formatMoney } from '$lib/custom-billing';
	import type { PageData } from './$types';

	export let data: PageData;
	$: o = data.offer;

	let busy = false;
	let startError: string | null = null;

	async function subscribe() {
		if (busy) return;
		busy = true;
		startError = null;
		try {
			const res = await fetch(`/api/payments/${encodeURIComponent(o.paymentId)}/subscribe`, { method: 'POST' });
			if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || 'Could not start the subscription. Please try again.');
			window.location.href = ((await res.json()) as { url: string }).url;
		} catch (e) {
			startError = e instanceof Error ? e.message : 'Could not start the subscription. Please try again.';
			busy = false;
		}
	}
</script>

<svelte:head><title>Subscribe — Appeals Doctor</title></svelte:head>
<Topbar title="Subscribe" subtitle={o.paymentName} />

<div class="content-area">
	<div class="card">
		<a class="back" href="/payments">← Back to Payments</a>
		<h1>{formatMoney(o.amount, o.currency)}<span>/month</span></h1>
		<p class="name">{o.contractName}</p>

		<dl>
			<div><dt>Monthly payment</dt><dd>{formatMoney(o.amount, o.currency)}</dd></div>
			<div><dt>Billing</dt><dd>Every month</dd></div>
			{#if o.startDate}<div><dt>Contract starts</dt><dd>{formatDay(o.startDate)}</dd></div>{/if}
			<div><dt>Contract ends</dt><dd>{o.endDate ? formatDay(o.endDate) : 'No end date'}</dd></div>
			{#if o.services.length}<div><dt>Services</dt><dd>{o.services.join(', ')}</dd></div>{/if}
		</dl>
		<p class="desc"><a href={`/payments?contract=${o.contractId}`}>View full contract details →</a></p>

		{#if o.status === 'ready'}
			{#if o.replacesPlan}
				<div class="alert alert-warn">Starting this subscription replaces your <strong>{o.replacesPlan}</strong>. That plan stops now.</div>
			{/if}
			<p class="desc">
				You pay the first month today. Stripe then charges you automatically every month{o.endDate ? ` until ${formatDay(o.endDate)}` : ''}.
				To cancel or change the plan, contact us.
			</p>
			{#if startError}<div class="alert alert-error" role="alert">{startError}</div>{/if}
			<button class="btn btn-primary btn-full" type="button" data-mutates disabled={busy} on:click={subscribe}>
				{busy ? 'Opening secure payment…' : `Subscribe · ${formatMoney(o.amount, o.currency)}/month`}
			</button>
		{:else if o.status === 'active'}
			<div class="alert alert-info">You're subscribed to this contract. Its monthly payments are collected automatically — there is nothing to pay here.</div>
		{:else if o.status === 'paid'}
			<div class="alert alert-info">This payment has already been paid. Thank you.</div>
		{:else if o.status === 'other_active'}
			<div class="alert alert-warn">Your account already has a custom subscription. Contact us to change it.</div>
		{:else if o.status === 'ended'}
			<div class="alert alert-warn">This contract has ended, so it can no longer be subscribed to. Contact us.</div>
		{:else}
			<div class="alert alert-warn">This payment isn't ready to be paid yet. We'll let you know when it is.</div>
		{/if}
	</div>
</div>

<style>
	.content-area { flex: 1; overflow-y: auto; padding: 22px 26px; }
	.card { background: white; border: 1px solid var(--grey-line); border-radius: 16px; padding: 28px; max-width: 520px; margin: 0 auto; }
	.back { font-size: 13px; color: var(--grey-text); text-decoration: none; }
	.back:hover { color: var(--navy); }
	h1 { font-size: 30px; font-weight: 800; color: var(--navy); margin: 10px 0 4px; }
	h1 span { font-size: 15px; font-weight: 600; color: var(--grey-text); }
	.name { color: var(--grey-text); font-size: 14px; margin: 0 0 18px; overflow-wrap: anywhere; }
	dl { margin: 0 0 16px; border: 1px solid var(--grey-line); border-radius: 12px; overflow: hidden; }
	dl div { display: flex; justify-content: space-between; gap: 16px; padding: 11px 14px; font-size: 13px; border-bottom: 1px solid var(--grey-line); }
	dl div:last-child { border-bottom: none; }
	dt { color: var(--grey-text); }
	dd { margin: 0; font-weight: 700; color: var(--navy); text-align: right; overflow-wrap: anywhere; }
	.desc { color: var(--grey-text); font-size: 13px; margin: 0 0 16px; line-height: 1.5; }
</style>
