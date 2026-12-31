<script lang="ts">
	/** The client's choice of how urgent a case is (Case.Priority): one button per picklist value. */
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
	<div class="line">
		<span class="label" id="priority-label">Priority</span>
		{#if closed || options.length === 0}
			<strong>{priority ?? '—'}</strong>
		{:else}
			<div class="seg" role="group" aria-labelledby="priority-label">
				{#each options as o (o)}
					<button
						type="submit"
						name="priority"
						value={o}
						class:high={o.toLowerCase() === 'high'}
						aria-pressed={o === priority}
						data-mutates
						disabled={saving}
					>{o}</button>
				{/each}
			</div>
		{/if}
	</div>
	{#if successMessage}<div class="msg ok" role="status">{successMessage}</div>{/if}
	{#if errorMessage}<div class="msg bad" role="alert">{errorMessage}</div>{/if}
</form>

<style>
	.priority { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; font-size: 13px; }
	.line { display: flex; align-items: center; gap: 10px; }
	.label { color: var(--grey-text); }
	strong { color: var(--navy); }
	.seg { display: inline-flex; border: 1px solid var(--grey-line); border-radius: 8px; overflow: hidden; }
	.seg button {
		border: 0; background: white; color: var(--navy); padding: 6px 12px; font: inherit; cursor: pointer;
	}
	.seg button + button { border-left: 1px solid var(--grey-line); }
	.seg button:hover:not(:disabled) { background: var(--grey-bg); }
	.seg button:focus-visible { outline: 2px solid var(--orange); outline-offset: -2px; }
	.seg button[aria-pressed='true'] { background: var(--navy); color: white; font-weight: 700; }
	.seg button.high[aria-pressed='true'] { background: #b91c1c; }
	.seg button:disabled { cursor: default; opacity: 0.7; }
	.msg { font-size: 12px; }
	.ok { color: #15803d; }
	.bad { color: #b91c1c; }
</style>
