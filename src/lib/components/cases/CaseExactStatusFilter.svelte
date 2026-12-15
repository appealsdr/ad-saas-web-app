<script lang="ts">
	/**
	 * "Detailed status": multi-select popover over the exact Salesforce Case.Status
	 * values, listed under the badge each one shows as. Nothing selected = any status.
	 */
	import { statusGroupVariant, type ExactStatusOption } from '$lib/cases/case-status';

	export let options: ExactStatusOption[] = [];
	export let selected: string[] = [];
	export let onChange: (next: string[]) => void = () => {};

	let open = false;
	let root: HTMLDivElement;

	$: chosen = new Set(selected.map((s) => s.toLowerCase()));
	$: label =
		selected.length === 0 ? 'Any' : selected.length === 1 ? selected[0] : `${selected.length} selected`;

	function toggle(status: string) {
		onChange(
			chosen.has(status.toLowerCase())
				? selected.filter((s) => s.toLowerCase() !== status.toLowerCase())
				: [...selected, status]
		);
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
		Detailed status: <strong>{label}</strong>
		<svg aria-hidden="true" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
	</button>
	{#if open}
		<div class="menu" role="group" aria-label="Filter by detailed status">
			{#each options as o (o.group)}
				<div class="group" role="group" aria-labelledby="exact-status-{o.group}">
					<div class="head" id="exact-status-{o.group}">
						<span class="dot dot-{statusGroupVariant(o.group)}" aria-hidden="true"></span>{o.label}
					</div>
					{#each o.statuses as status (status)}
						<label class="opt">
							<input type="checkbox" checked={chosen.has(status.toLowerCase())} on:change={() => toggle(status)} />
							<span>{status}</span>
						</label>
					{/each}
				</div>
			{/each}
			{#if selected.length > 0}
				<button type="button" class="clear" on:click={() => onChange([])}>Clear</button>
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
		position: absolute; top: calc(100% + 6px); left: 0; z-index: 30; min-width: 260px; max-width: 320px;
		max-height: 420px; overflow-y: auto; background: white; border: 1px solid var(--grey-line);
		border-radius: var(--radius); box-shadow: var(--shadow-lg); padding: 8px;
	}
	.group + .group { border-top: 1px solid var(--grey-line); margin-top: 4px; padding-top: 4px; }
	.head {
		display: flex; align-items: center; gap: 7px; padding: 6px 10px 2px;
		font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--grey-text);
	}
	.dot { width: 8px; height: 8px; border-radius: 50%; background: #8a97b3; }
	/* Same colours as the status chips and badges (STATUS_GROUPS in $lib/cases/case-status). */
	.dot-orange { background: var(--orange); }
	.dot-red { background: var(--red); }
	.dot-blue { background: var(--blue); }
	.dot-green { background: var(--green); }
	.opt { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border-radius: 6px; font-size: 13px; cursor: pointer; color: var(--navy); }
	.opt:hover { background: var(--grey-bg); }
	.clear {
		display: block; width: 100%; margin-top: 4px; padding: 8px 10px; border: none; border-top: 1px solid var(--grey-line);
		background: transparent; text-align: left; font-size: 13px; font-weight: 600; color: var(--navy); cursor: pointer;
	}
</style>
