<script lang="ts">
	/** The client's choice of how urgent a case is (Case.Priority). Saves as soon as it is changed. */
	import { enhance } from '$app/forms';

	export let priority: string | null;
	export let options: string[] = [];
	export let closed = false;
	export let successMessage: string | undefined = undefined;
	export let errorMessage: string | undefined = undefined;
	export let onMutated: () => Promise<unknown>;

	let saving = false;
</script>

<form
	method="POST"
	action="?/set_priority"
	class="priority"
	use:enhance={() => {
		saving = true;
		return async ({ result, update }) => {
			if (result.type === 'success') await onMutated();
			await update({ reset: false, invalidateAll: false });
			saving = false;
		};
	}}
>
	<label>
		<span>Priority</span>
		{#if closed || options.length === 0}
			<strong>{priority ?? '—'}</strong>
		{:else}
			<select
				class="form-control"
				name="priority"
				data-mutates
				disabled={saving}
				value={priority ?? ''}
				on:change={(e) => e.currentTarget.form?.requestSubmit()}
			>
				{#if !priority}<option value="" disabled>Choose…</option>{/if}
				{#each options as o (o)}<option value={o}>{o}</option>{/each}
			</select>
		{/if}
	</label>
	{#if successMessage}<div class="msg ok" role="status">{successMessage}</div>{/if}
	{#if errorMessage}<div class="msg bad" role="alert">{errorMessage}</div>{/if}
</form>

<style>
	.priority { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; font-size: 13px; }
	label { display: flex; align-items: center; gap: 10px; color: var(--grey-text); }
	select { width: auto; }
	strong { color: var(--navy); }
	.msg { font-size: 12px; }
	.ok { color: #15803d; }
	.bad { color: #b91c1c; }
</style>
