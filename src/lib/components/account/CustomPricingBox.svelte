<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { CUSTOM_TERMS, MAX_CASES_PER_MONTH, MAX_NEEDS_LENGTH, type CustomSubscriptionState } from '$lib/custom-subscription';

	export let state: CustomSubscriptionState;
	export let stores: { id: string; name: string }[] = [];

	let open = false;
	let busy = false;
	let sent = false;
	let sendError: string | null = null;
	let storeId = '';
	let termMonths = 12;
	let casesPerMonth: number | null = null;
	let phone = '';
	let bestTime = '';
	let needs = '';

	$: locked = sent || state.status === 'requested' || state.status === 'agreed';

	const fmtDate = (iso: string) => new Date(iso).toLocaleDateString();

	async function send() {
		if (busy) return;
		busy = true;
		sendError = null;
		try {
			const res = await fetch('/api/subscription/custom', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ storeId, termMonths, casesPerMonth, phone, bestTime, needs })
			});
			if (!res.ok) {
				if (res.status === 409) await invalidateAll();
				throw new Error((await res.json().catch(() => null))?.message || 'We could not send your request. Please try again.');
			}
			sent = true;
			open = false;
			await invalidateAll();
		} catch (e) {
			sendError = e instanceof Error ? e.message : 'We could not send your request. Please try again.';
		} finally {
			busy = false;
		}
	}
</script>

<section class="custom" aria-labelledby="custom-title">
	<div class="head">
		<div>
			<h3 id="custom-title">Custom pricing</h3>
			<p>
				{#if state.status === 'agreed'}
					Your custom subscription has been agreed.
				{:else if locked}
					<strong>Request received{state.status === 'requested' && state.requestedAt ? ` on ${fmtDate(state.requestedAt)}` : ''}.</strong>
					Our team will contact you to agree the price and terms.
				{:else if state.status === 'unlinked'}
					Your account is still being set up. Custom pricing will be available once that finishes.
				{:else}
					Need something the plans above don't cover? Tell us about it and we'll prepare a price for you.
				{/if}
			</p>
		</div>
		{#if !open}
			<button type="button" class="btn btn-primary" data-mutates disabled={locked || state.status !== 'available'} on:click={() => (open = true)}>
				{locked ? (state.status === 'agreed' ? 'Agreed' : 'Request sent') : 'Request custom pricing'}
			</button>
		{/if}
	</div>

	{#if open && !locked}
		<form on:submit|preventDefault={send}>
			<div class="fields">
				<label>Store
					<select bind:value={storeId}>
						<option value="">All stores</option>
						{#each stores as s (s.id)}<option value={s.id}>{s.name}</option>{/each}
					</select>
				</label>
				<label>Contract term
					<select bind:value={termMonths}>
						{#each CUSTOM_TERMS as t}<option value={t}>{t} months</option>{/each}
					</select>
				</label>
				<label><span>Expected cases per month <em>optional</em></span>
					<input type="number" min="0" max={MAX_CASES_PER_MONTH} step="1" bind:value={casesPerMonth} />
				</label>
				<label><span>Phone <em>optional</em></span>
					<input type="tel" maxlength="40" autocomplete="tel" bind:value={phone} />
				</label>
				<label class="wide"><span>Best time to contact you <em>optional</em></span>
					<input type="text" maxlength="120" bind:value={bestTime} />
				</label>
				<label class="wide">What do you need covered?
					<textarea rows="5" required maxlength={MAX_NEEDS_LENGTH} bind:value={needs}></textarea>
				</label>
			</div>
			{#if sendError}<div class="error" role="alert">{sendError}</div>{/if}
			<div class="actions">
				<button type="submit" class="btn btn-primary" data-mutates disabled={busy || !needs.trim()}>{busy ? 'Sending…' : 'Send request'}</button>
				<button type="button" class="btn btn-outline" disabled={busy} on:click={() => (open = false)}>Cancel</button>
			</div>
		</form>
	{:else if sendError}
		<div class="error" role="alert">{sendError}</div>
	{/if}
</section>

<style>
	.custom { margin-top: 18px; background: white; border: 1px solid var(--grey-line); border-radius: var(--radius); padding: 22px; }
	.head { display: flex; align-items: center; justify-content: space-between; gap: 18px; flex-wrap: wrap; }
	.head > div { flex: 1; min-width: 240px; }
	h3 { margin: 0 0 6px; font-size: 17px; font-weight: 800; color: var(--navy); }
	p { margin: 0; font-size: 13px; line-height: 1.5; color: var(--grey-text); }
	form { margin-top: 18px; border-top: 1px solid var(--grey-line); padding-top: 18px; }
	.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
	label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; font-weight: 700; color: var(--navy); }
	label em { font-style: normal; font-weight: 400; color: var(--grey-text); }
	label.wide { grid-column: 1 / -1; }
	input, select, textarea { font: inherit; font-size: 13px; font-weight: 400; color: var(--navy); background: white; border: 1px solid var(--grey-line); border-radius: 9px; padding: 9px 11px; }
	textarea { resize: vertical; }
	.actions { display: flex; gap: 10px; margin-top: 16px; }
	.error { margin-top: 14px; background: #fee2e2; border: 1px solid #fca5a5; color: #b91c1c; border-radius: 9px; padding: 10px 14px; font-size: 13px; }
</style>
