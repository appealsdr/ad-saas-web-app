<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/stores';
	import type { ActionData, PageData } from './$types';
	export let data: PageData;
	export let form: ActionData;
	let busy = false;
	$: base = `/admin/accounts/${$page.params.accountId}`;
	$: done = form && 'ok' in form && form.ok ? form.ok : null;
	$: failed = form && 'error' in form ? form.error : null;
	let pickKeep = '';
	let pickFrom = '';
	$: if (!pickFrom && data.from) pickFrom = data.from;
	$: if (!pickKeep && data.keep) pickKeep = data.keep;
	const sp = (s: string) => (s === 'connected' ? 'Connected' : s === 'error' ? 'Error' : 'Not connected');
</script>

<svelte:head><title>Merge stores — Admin</title></svelte:head>

<p><a href="{base}/stores">← Back to Stores</a></p>
<h1 class="adm-h1">Merge stores</h1>

{#if done}
	<div class="adm-alert ok" role="status">
		<strong>Merged.</strong> The duplicate store was folded into the final store and removed.
		<a href="{base}/records/store/{done.keep}">Open the final store →</a>
		<div class="adm-muted" style="margin-top:6px">
			Moved:
			{#each Object.entries(done.moved).filter(([, n]) => n > 0) as [k, n], i}{i ? ', ' : ''}{n} {k.replace(/_/g, ' ')}{:else}no related records{/each}.
		</div>
		<div class="adm-muted" style="margin-top:6px">
			{#if !done.salesforce.attempted}Salesforce: not updated{done.salesforce.note ? ` — ${done.salesforce.note}` : ''}.
			{:else}
				Salesforce: {done.salesforce.adopted ? 'the final store took over the merged store’s Salesforce store.' : 'records re-pointed to the final Salesforce store.'}
				{#each done.salesforce.objects.filter((o) => o.moved || o.failed.length) as o}<div>{o.object}: {o.moved} moved{o.failed.length ? `, ${o.failed.length} failed` : ''}</div>{/each}
				{#if done.salesforce.retired}The old Salesforce store was renamed “[Merged → …]” and detached.{/if}
				{done.salesforce.note ?? ''}
			{/if}
		</div>
		{#each done.salesforce.objects as o}{#each o.failed as f}<div class="adm-muted">⚠ {o.object} {f.id}: {f.error}</div>{/each}{/each}
	</div>
{:else if !data.survivor || !data.source}
	{#if data.error}<div class="adm-alert error" role="alert">{data.error}</div>{/if}
	<p class="adm-sub">Use this when the client created a store (and granted SP-API access) and a second store was later created for the same Amazon seller, so cases and documents ended up split. Pick the store that stays and the duplicate to fold into it.</p>
	<form method="GET" class="adm-card">
		<div class="adm-row">
			<label class="grow">Store that stays
				<select name="keep" required bind:value={pickKeep}>
					<option value="">Choose…</option>
					{#each data.stores as s}<option value={s.id} disabled={s.id === pickFrom}>{s.name}{s.seller_id ? ` · ${s.seller_id}` : ''} · {sp(s.spapi_status)}</option>{/each}
				</select></label>
			<label class="grow">Store to merge into it (will be removed)
				<select name="from" required bind:value={pickFrom}>
					<option value="">Choose…</option>
					{#each data.stores as s}<option value={s.id} disabled={s.id === pickKeep}>{s.name}{s.seller_id ? ` · ${s.seller_id}` : ''} · {sp(s.spapi_status)}</option>{/each}
				</select></label>
			<button class="adm-btn" type="submit">Review merge</button>
		</div>
		{#if data.stores.length < 2}<p class="adm-muted" style="margin:0">This account has fewer than two stores.</p>{/if}
	</form>
{:else}
	{@const S = data.survivor}
	{@const T = data.source}
	<p class="adm-sub">
		<strong>{T.store.name}</strong> will be merged <em>into</em> <strong>{S.store.name}</strong> and then removed.
		<a href="{base}/stores/merge?keep={T.store.id}&from={S.store.id}">Swap which store stays ⇄</a>
	</p>
	{#if failed}<div class="adm-alert error" role="alert">{failed}</div>{/if}
	{#if !data.canMerge}<div class="adm-alert warn">Your role is read-only; you can review but not merge.</div>{/if}
	{#if data.preview?.length}
		<div class="adm-alert warn" role="note"><strong>Check before merging</strong><ul>{#each data.preview as w}<li>{w}</li>{/each}</ul></div>
	{/if}

	<form method="POST" action="?/merge" use:enhance={() => { busy = true; return async ({ update }) => { await update({ reset: false }); busy = false; }; }}>
		<input type="hidden" name="keep" value={S.store.id} />
		<input type="hidden" name="from" value={T.store.id} />

		<section class="adm-card">
			<h2>1 · Store details</h2>
			<p class="adm-muted">Pick the value the final store should have. Identical rows are hidden.</p>
			<table class="adm-table">
				<thead><tr><th>Field</th><th>Keep from {S.store.name} (final)</th><th>Use from {T.store.name}</th></tr></thead>
				<tbody>
					{#each data.fields.filter((f) => (f.survivor ?? '') !== (f.source ?? '')) as f}
						<tr>
							<td>{f.label}</td>
							<td><label class="opt"><input type="radio" name="f_{f.key}" value="survivor" checked={!(f.source && !f.survivor)} /> {f.survivor ?? '—'}</label></td>
							<td><label class="opt"><input type="radio" name="f_{f.key}" value="source" checked={!!(f.source && !f.survivor)} /> {f.source ?? '—'}</label></td>
						</tr>
					{:else}
						<tr><td colspan="3" class="adm-muted">The two stores have identical details.</td></tr>
					{/each}
				</tbody>
			</table>
		</section>

		<section class="adm-card">
			<h2>2 · Amazon SP-API connection</h2>
			<p class="adm-muted">The final store keeps ONE connection. The other store's token and Amazon monitoring state (health, notification subscriptions, snapshots) are discarded; monitoring history and findings are kept. SPN access counts as granted if either store has it.</p>
			<table class="adm-table">
				<thead><tr><th>Keep</th><th>Store</th><th>Status</th><th>Amazon seller</th></tr></thead>
				<tbody>
					{#each [{ s: S, v: 'survivor' }, { s: T, v: 'source' }] as row}
						<tr>
							<td><input type="radio" name="connection" value={row.v} checked={data.defaults?.connection === row.v} disabled={!row.s.store.has_token && row.v === 'source'} aria-label="Keep the connection of {row.s.store.name}" /></td>
							<td>{row.s.store.name}</td>
							<td>{sp(row.s.store.spapi_status)}{#if row.s.store.spapi_last_error}<div style="color:var(--red)">{row.s.store.spapi_last_error}</div>{/if}</td>
							<td class="adm-mono">{row.s.store.spapi_connected_seller_id ?? '—'}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</section>

		<section class="adm-card">
			<h2>3 · What moves to {S.store.name}</h2>
			<p class="adm-muted">Always moved, nothing to choose: documents, case documents, chat history, contracts, upload links and Amazon monitoring history.</p>
			<table class="adm-table">
				<thead><tr><th></th><th>{S.store.name} (stays)</th><th>{T.store.name} (moves)</th></tr></thead>
				<tbody>
					<tr><td>Store documents</td><td>{S.counts.storeDocuments}</td><td>{T.counts.storeDocuments}</td></tr>
					<tr><td>Case documents</td><td>{S.counts.caseDocuments}</td><td>{T.counts.caseDocuments}</td></tr>
					<tr><td>Chat messages</td><td>{S.counts.chatMessages}</td><td>{T.counts.chatMessages}</td></tr>
					<tr><td>Contracts</td><td>{S.counts.contracts}</td><td>{T.counts.contracts}</td></tr>
					<tr><td>Open Amazon findings</td><td>{S.counts.openFindings}</td><td>{T.counts.openFindings}</td></tr>
				</tbody>
			</table>
		</section>

		<section class="adm-card">
			<h2>4 · Salesforce</h2>
			<label class="opt"><input type="checkbox" name="salesforce" checked={data.defaults?.salesforce} disabled={!T.store.sfdc_store_id} />
				Update Salesforce: move this store's Cases, Service Contracts, Opportunities, messages and required files to the final Salesforce store, apply the chosen field values there, then rename and detach the old Store__c</label>
			<p class="adm-muted">Final: <span class="adm-mono">{S.store.sfdc_store_id ?? 'not in Salesforce'}</span> · Merged: <span class="adm-mono">{T.store.sfdc_store_id ?? 'not in Salesforce'}</span>.
				{#if !S.store.sfdc_store_id && T.store.sfdc_store_id}The final store is not in Salesforce, so it simply takes over the merged store's Salesforce store and the cases stay where they are.{/if}
				Nothing is ever deleted in Salesforce. The app only shows a case while the case's Store__c equals the store's Salesforce link, so leave this on unless Salesforce is being fixed separately.</p>
		</section>

		<section class="adm-card">
			<h2>5 · Confirm</h2>
			<div class="adm-row">
				<label class="grow">Reason (audited)<input name="reason" required minlength="5" maxlength="500" placeholder="e.g. Client's store was created twice under different names" /></label>
				<label class="grow">Type the final store's name to confirm: <strong>{S.store.name}</strong><input name="confirm" required autocomplete="off" /></label>
			</div>
			<div class="actions"><button class="adm-btn" type="submit" disabled={busy || !data.canMerge}>{busy ? 'Merging…' : 'Merge stores'}</button></div>
		</section>
	</form>
{/if}

<style>
	h2 { font-size: 16px; margin: 0 0 6px; color: var(--navy); }
	.opt { display: block; margin: 5px 0; }
	.grow { flex: 1; min-width: 240px; }
	.actions { display: flex; justify-content: flex-end; margin-top: 4px; }
	select { border: 1.5px solid var(--grey-line); border-radius: 8px; padding: 6px 8px; font-size: 13px; background: #fff; color: var(--navy); width: 100%; }
</style>
