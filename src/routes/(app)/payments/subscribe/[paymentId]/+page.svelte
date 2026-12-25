<script lang="ts">
	import Topbar from '$components/layout/Topbar.svelte';
	import { formatDay, formatMoney } from '$lib/custom-billing';
	import type { SubscriptionMethod } from '$lib/payments/fees';
	import type { PageData } from './$types';

	export let data: PageData;
	$: o = data.offer;
	let method: SubscriptionMethod = 'card';
	// The bank option is a US account debit, so only for dollar contracts.
	$: bankAllowed = o.currency === 'USD';
	$: fee = method === 'card' ? data.cardFee : 0;
	$: monthly = o.amount + fee;

	let busy = false;
	let startError: string | null = null;

	async function subscribe() {
		if (busy) return;
		busy = true;
		startError = null;
		try {
			const res = await fetch(`/api/payments/${encodeURIComponent(o.paymentId)}/subscribe`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method })
			});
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

		{#if data.inFlight?.kind === 'processing'}
			<div class="alert alert-info" role="status">
				<strong>Your payment is processing.</strong> You started it on {new Date(data.inFlight.startedAt).toLocaleDateString()}.
				Bank payments can take several business days, and your subscription shows as paid once it clears. Please don't pay again.
			</div>
		{:else if data.inFlight?.kind === 'verification'}
			<div class="alert alert-warn" role="status">
				<strong>Verify your bank account to finish this payment.</strong> Stripe emails you instructions, usually within 1–2 business days.
				{#if data.inFlight.url}<a href={data.inFlight.url} target="_blank" rel="noopener noreferrer">Verify your bank account →</a>{/if}
			</div>
		{:else if o.status === 'ready'}
			{#if o.replacesPlan}
				<div class="alert alert-warn">Starting this subscription replaces your <strong>{o.replacesPlan}</strong>. That plan stops now.</div>
			{/if}
			<p class="desc">
				You pay the first month today. Stripe then charges you automatically every month{o.endDate ? ` until ${formatDay(o.endDate)}` : ''}.
				To cancel or change the plan, contact us.
			</p>
			{#if data.lastFailure}
				<div class="alert alert-error">Your last attempt did not go through: {data.lastFailure} You have not been charged, and you can try again.</div>
			{/if}
			<fieldset class="methods">
				<legend>Pay by</legend>
				<label><input type="radio" bind:group={method} value="card" /> Card{data.cardFee > 0 ? ` (+ ${formatMoney(data.cardFee, o.currency)} processing fee)` : ''}</label>
				{#if bankAllowed}<label><input type="radio" bind:group={method} value="us_bank_account" /> US bank account (no fee)</label>{/if}
			</fieldset>
			{#if fee > 0}
				<dl>
					<div><dt>Monthly payment</dt><dd>{formatMoney(o.amount, o.currency)}</dd></div>
					<div><dt>Card processing fee</dt><dd>{formatMoney(fee, o.currency)}</dd></div>
					<div><dt>Charged every month</dt><dd>{formatMoney(monthly, o.currency)}</dd></div>
				</dl>
			{/if}
			{#if startError}<div class="alert alert-error" role="alert">{startError}</div>{/if}
			<button class="btn btn-primary btn-full" type="button" data-mutates disabled={busy} on:click={subscribe}>
				{busy ? 'Opening secure payment…' : `Subscribe · ${formatMoney(monthly, o.currency)}/month`}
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
	.methods { border: 1px solid var(--grey-line); border-radius: 12px; padding: 10px 14px; margin: 0 0 16px; display: flex; flex-direction: column; gap: 8px; font-size: 13px; color: var(--navy); }
	.methods legend { font-size: 12px; color: var(--grey-text); padding: 0 4px; }
	.desc { color: var(--grey-text); font-size: 13px; margin: 0 0 16px; line-height: 1.5; }
</style>
