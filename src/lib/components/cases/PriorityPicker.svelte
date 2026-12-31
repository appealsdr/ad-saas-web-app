<script lang="ts">
	/**
	 * Priority of one case, changed from a list row. Posts to the case page's set_priority action, so the
	 * same tenant and assistant checks apply. Closed cases and cases without a local store show text only.
	 */
	import { deserialize } from '$app/forms';
	import type { IssueRow } from '$lib/cases/case-list';
	import { isClosedCase } from '$lib/cases/case-status';

	export let item: IssueRow;
	export let options: readonly string[] = [];
	export let onChanged: () => Promise<unknown> = async () => {};

	/** The value being saved, shown until the refreshed list arrives. */
	let pending: string | null = null;
	let failed = '';

	$: value = pending ?? item.Priority ?? '';
	$: editable = options.length > 0 && !!item.localStoreId && !isClosedCase(item);

	async function save(next: string) {
		pending = next;
		failed = '';
		try {
			const body = new FormData();
			body.set('priority', next);
			const res = await fetch(`/stores/${item.localStoreId}/issues/${item.Id}?/set_priority`, {
				method: 'POST',
				headers: { accept: 'application/json', 'x-sveltekit-action': 'true' },
				body
			});
			const result = deserialize(await res.text());
			if (result.type === 'success') await onChanged();
			else failed = (result.type === 'failure' && String(result.data?.priorityError ?? '')) || 'Not saved';
		} catch {
			failed = 'Not saved';
		}
		pending = null;
	}
</script>

{#if editable}
	<select
		class="picker"
		class:high={value.toLowerCase() === 'high'}
		aria-label={`Priority of case ${item.CaseNumber}`}
		data-mutates
		disabled={pending !== null}
		{value}
		on:click|stopPropagation
		on:change={(e) => save(e.currentTarget.value)}
	>
		{#if !item.Priority}<option value="" disabled>Set priority</option>{/if}
		{#each options as o (o)}<option value={o}>{o}</option>{/each}
	</select>
	{#if failed}<span class="bad" role="alert">{failed}</span>{/if}
{:else}
	<span class:high={value.toLowerCase() === 'high'}>{value || '—'}</span>
{/if}

<style>
	.picker {
		font: inherit; font-size: 12px; padding: 4px 6px; border-radius: 6px;
		border: 1px solid var(--grey-line); background: white; color: var(--navy); cursor: pointer;
	}
	.high { color: #b91c1c; font-weight: 700; }
	.bad { display: block; font-size: 11px; color: #b91c1c; }
</style>
