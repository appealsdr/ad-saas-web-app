<script lang="ts">
	/** The account's custom subscription: ready to start, active, payment failed or ended. */
	import { formatDay, formatMoney, type AccountCustomPlan } from '$lib/custom-billing';

	export let plan: AccountCustomPlan | null = null;
	/** The account's active plan is a custom subscription. */
	export let active = false;
	export let price: number | null = null;
	export let endDate: string | null = null;
	export let cancelling = false;
	export let busy = false;
	export let onUpdatePayment: () => void = () => {};

	$: failed = active && !!plan?.active?.paymentFailed;
</script>

{#if active}
	<section class="card" class:failed aria-label="Custom subscription">
		<div class="body">
			<h3>{failed ? 'Payment needed' : 'Your custom subscription'}</h3>
			{#if price != null}<div class="price">{formatMoney(price)}<span>/month</span></div>{/if}
			<p>
				{#if failed}
					We couldn't charge your payment method. Update it to keep your plan active.
				{:else if cancelling && endDate}
					Your plan ends on {formatDay(endDate)}.
				{:else if plan?.active?.nextCharge}
					Next charge on {formatDay(plan.active.nextCharge)}{endDate ? ` · contract ends ${formatDay(endDate)}` : ''}.
				{:else if endDate}
					Active until {formatDay(endDate)}.
				{/if}
				To change this plan, contact us.
			</p>
			<a href="/payments">View contract and payments →</a>
		</div>
		<button type="button" class="btn {failed ? 'btn-primary' : 'btn-outline'}" data-mutates disabled={busy} on:click={onUpdatePayment}>
			{busy ? 'Opening…' : 'Update payment method'}
		</button>
	</section>
{:else if plan?.offer}
	{@const o = plan.offer}
	<section class="card ready" aria-label="Custom subscription ready">
		<div class="body">
			<h3>Your plan is ready</h3>
			<div class="price">{formatMoney(o.amount, o.currency)}<span>/month</span></div>
			<p>
				<strong>{o.contractName}</strong><br />
				Billed monthly{o.startDate ? ` · starts ${formatDay(o.startDate)}` : ''}{o.endDate ? ` · ends ${formatDay(o.endDate)}` : ''}
				{#if o.services.length}<br />Services: {o.services.join(', ')}{/if}
			</p>
		</div>
		{#if o.processing}
			<a class="btn btn-outline" href={`/payments/subscribe/${o.paymentId}`}>Payment processing</a>
		{:else}
			<a class="btn btn-primary" data-mutates href={`/payments/subscribe/${o.paymentId}`}>Start subscription</a>
		{/if}
	</section>
{:else if plan?.endedOn}
	<p class="ended">Your custom plan ended on {formatDay(plan.endedOn)}.</p>
{/if}

<style>
	.card { display: flex; justify-content: space-between; align-items: center; gap: 18px; flex-wrap: wrap; background: white; border: 2px solid var(--orange); border-radius: var(--radius); padding: 22px; margin-bottom: 18px; }
	.card.failed { border-color: #fca5a5; background: #fef2f2; }
	.body { flex: 1; min-width: 240px; }
	h3 { margin: 0 0 6px; font-size: 17px; font-weight: 800; color: var(--navy); }
	.price { font-size: 26px; font-weight: 800; color: var(--navy); }
	.price span { font-size: 13px; font-weight: 600; color: var(--grey-text); }
	p { margin: 6px 0; font-size: 13px; line-height: 1.5; color: var(--grey-text); overflow-wrap: anywhere; }
	a:not(.btn) { font-size: 13px; color: var(--orange); font-weight: 600; text-decoration: none; }
	.ended { background: white; border: 1px solid var(--grey-line); border-radius: var(--radius); padding: 14px 18px; margin-bottom: 18px; color: var(--navy); }
</style>
