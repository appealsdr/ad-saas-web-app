<script lang="ts">
	/** "Service" (Salesforce record type) multi-select popover. Nothing selected = any service. */
	export let options: string[] = [];
	export let selected: string[] = [];
	export let onChange: (next: string[]) => void = () => {};

	let open = false;
	let root: HTMLDivElement;

	$: label =
		selected.length === 0 ? 'Any' : selected.length === 1 ? selected[0] : `${selected.length} selected`;

	function toggle(name: string) {
		onChange(selected.includes(name) ? selected.filter((s) => s !== name) : [...selected, name]);
	}
	function onWindowClick(e: MouseEvent) {
		if (open && root && !root.contains(e.target as Node)) open = false;
	}
	function onKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape' && open) {
			open = false;
			root.querySelector<HTMLButtonElement>('button.trigger')?.focus();
		}
	}
</script>

<svelte:window on:click={onWindowClick} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="wrap" bind:this={root} on:keydown={onKeydown}>
	<button
		type="button"
		class="trigger"
		class:active={selected.length > 0}
		aria-haspopup="true"
		aria-expanded={open}
		on:click={() => (open = !open)}
	>
		Service: <strong>{label}</strong>
		<svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
	</button>
	{#if open}
		<div class="menu" role="group" aria-label="Filter by service">
			{#if options.length === 0}
				<p class="none">No services yet.</p>
			{:else}
				{#each options as name (name)}
					<label class="opt">
						<input type="checkbox" checked={selected.includes(name)} on:change={() => toggle(name)} />
						<span>{name}</span>
					</label>
				{/each}
				{#if selected.length > 0}
					<button type="button" class="clear" on:click={() => onChange([])}>Clear</button>
				{/if}
			{/if}
		</div>
	{/if}
</div>

<style>
	.wrap { position: relative; }
	.trigger {
		display: inline-flex; align-items: center; gap: 6px; background: white;
		border: 1px solid #c9d2e1; border-radius: 8px; padding: 8px 12px;
		font-size: 13px; font-weight: 500; color: var(--navy); cursor: pointer;
	}
	.trigger strong { font-weight: 700; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.trigger.active { border-color: var(--navy); }
	.trigger:focus-visible { outline: 2px solid var(--orange); outline-offset: 1px; }
	.menu {
		position: absolute; top: calc(100% + 6px); left: 0; z-index: 30; min-width: 240px; max-width: 320px;
		max-height: 320px; overflow-y: auto; background: white; border: 1px solid var(--grey-line);
		border-radius: var(--radius); box-shadow: var(--shadow-lg); padding: 8px;
	}
	.opt { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 6px; font-size: 13px; cursor: pointer; color: var(--navy); }
	.opt:hover { background: var(--grey-bg); }
	.none { margin: 0; padding: 8px 10px; font-size: 13px; color: var(--grey-text); }
	.clear {
		display: block; width: 100%; margin-top: 4px; padding: 8px 10px; border: none; border-top: 1px solid var(--grey-line);
		background: transparent; text-align: left; font-size: 13px; font-weight: 600; color: var(--navy); cursor: pointer;
	}
</style>
