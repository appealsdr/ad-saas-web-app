<script lang="ts">
	/**
	 * Cases header bar, shared by both layouts: view tabs (standard + saved), search, Service filter,
	 * status chips, layout switch and counts. A change to the filters that isn't saved shows a strip
	 * to reset it, update the view, or save it as a new one.
	 */
	import type { CaseViewMode } from '$lib/cases/case-list';
	import {
		availableStatuses,
		selectedStatuses,
		statusGroupLabel,
		type CaseView,
		type CaseViewFilters,
		type StatusGroup
	} from '$lib/cases/case-views';
	import CaseServiceFilter from './CaseServiceFilter.svelte';

	export let views: CaseView[] = [];
	export let activeView: CaseView;
	/** Cases per view id (no search applied). */
	export let viewCounts: Record<string, number> = {};
	export let filters: CaseViewFilters = { recordTypes: [], statuses: [] };
	export let modified = false;
	export let serviceOptions: string[] = [];
	export let statusCounts: Record<StatusGroup, number> = { open: 0, in_progress: 0, waiting: 0, resolved: 0 };

	export let query = '';
	export let view: CaseViewMode = 'table';
	export let shownCount = 0;
	export let totalCount = 0;
	export let storesTotal = 0;
	export let saving = false;

	export let onSearch: (query: string) => void = () => {};
	export let onView: (view: CaseViewMode) => void = () => {};
	export let onSelectView: (id: string) => void = () => {};
	export let onNewView: () => void = () => {};
	export let onEditView: () => void = () => {};
	export let onToggleStatus: (group: StatusGroup) => void = () => {};
	export let onClearStatus: () => void = () => {};
	export let onServices: (types: string[]) => void = () => {};
	export let onReset: () => void = () => {};
	export let onUpdateView: () => void = () => {};
	export let onSaveAsNew: () => void = () => {};

	const LAYOUTS: { id: CaseViewMode; label: string }[] = [
		{ id: 'table', label: 'Table' },
		{ id: 'split', label: 'Split' }
	];

	$: standard = views.filter((v) => v.kind === 'system');
	$: custom = views.filter((v) => v.kind !== 'system');
	$: chips = availableStatuses(activeView);
	$: selected = selectedStatuses(activeView, filters);
</script>

<div class="views">
	<div class="tabs" role="group" aria-label="Case views">
		{#each standard as v (v.id)}
			<button type="button" class="tab" class:active={v.id === activeView.id} aria-pressed={v.id === activeView.id} on:click={() => onSelectView(v.id)}>
				{v.name}<span class="n">{viewCounts[v.id] ?? 0}</span>
			</button>
		{/each}
		{#if custom.length > 0}
			<span class="sep" aria-hidden="true"></span>
			{#each custom as v (v.id)}
				<button type="button" class="tab" class:active={v.id === activeView.id} aria-pressed={v.id === activeView.id} on:click={() => onSelectView(v.id)}>
					<svg class="who" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
						{#if v.kind === 'shared'}
							<circle cx="9" cy="8" r="3.2" /><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" /><circle cx="17" cy="9" r="2.4" /><path d="M17 14.2c2.4 0 4 1.8 4 4.3" />
						{:else}
							<circle cx="12" cy="8" r="3.6" /><path d="M5 20c0-3.9 3.1-7 7-7s7 3.1 7 7" />
						{/if}
					</svg>
					<span class="sr-only">{v.kind === 'shared' ? 'Shared view: ' : 'Personal view: '}</span>{v.name}<span class="n">{viewCounts[v.id] ?? 0}</span>
				</button>
			{/each}
		{/if}
		<button type="button" class="new" on:click={onNewView}>
			<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
			New view
		</button>
	</div>
</div>

<div class="bar">
	<div class="search-wrap">
		<input
			type="search"
			class="form-control"
			placeholder="Search by case #, subject, or store…"
			aria-label="Search cases"
			value={query}
			on:input={(e) => onSearch(e.currentTarget.value)}
		/>
	</div>
	<CaseServiceFilter options={serviceOptions} selected={filters.recordTypes} onChange={onServices} />
	<div class="right">
		{#if activeView.editable}
			<button type="button" class="btn btn-outline btn-sm" on:click={onEditView}>Edit view</button>
		{:else if activeView.kind === 'system'}
			<span class="locked">Standard view</span>
		{/if}
		<div class="segmented" role="group" aria-label="Layout">
			{#each LAYOUTS as l (l.id)}
				<button type="button" class:active={view === l.id} aria-pressed={view === l.id} on:click={() => onView(l.id)}>{l.label}</button>
			{/each}
		</div>
		<div class="count">
			{shownCount} of {totalCount}
			· {storesTotal} store{storesTotal === 1 ? '' : 's'}
		</div>
	</div>
</div>

<div class="status-row" role="group" aria-label="Filter by status">
	<span class="lbl">Status</span>
	{#each chips as g (g)}
		<button type="button" class="chip" class:on={selected.includes(g)} aria-pressed={selected.includes(g)} on:click={() => onToggleStatus(g)}>
			<span class="dot dot-{g}" aria-hidden="true"></span>{statusGroupLabel(g)}<span class="c">{statusCounts[g]}</span>
		</button>
	{/each}
	{#if selected.length > 0}
		<button type="button" class="link" on:click={onClearStatus}>Show all</button>
	{/if}
</div>

{#if modified}
	<div class="strip" role="status">
		<span><strong>Filters changed.</strong> Not saved to “{activeView.name}” yet.</span>
		<span class="actions">
			<button type="button" class="link" on:click={onReset}>Reset</button>
			{#if activeView.editable}
				<button type="button" class="btn btn-outline btn-sm" data-mutates disabled={saving} on:click={onUpdateView}>
					{saving ? 'Saving…' : `Update “${activeView.name}”`}
				</button>
			{/if}
			<button type="button" class="btn btn-primary btn-sm" on:click={onSaveAsNew}>Save as new view…</button>
		</span>
	</div>
{/if}

<style>
	.views { margin-bottom: 12px; border-bottom: 1px solid var(--grey-line); }
	.tabs { display: flex; align-items: center; gap: 2px; overflow-x: auto; }
	.tab {
		display: inline-flex; align-items: center; gap: 7px; background: transparent; border: none;
		border-bottom: 3px solid transparent; padding: 10px 12px 9px; margin-bottom: -1px;
		font-size: 13px; font-weight: 600; color: var(--grey-text); white-space: nowrap; cursor: pointer;
	}
	.tab:hover { color: var(--navy); }
	.tab:focus-visible, .new:focus-visible, .chip:focus-visible, .link:focus-visible { outline: 2px solid var(--orange); outline-offset: 1px; }
	.tab.active { color: var(--navy); border-bottom-color: var(--orange); }
	.tab .n { font-size: 11px; font-weight: 600; border-radius: 999px; padding: 1px 7px; background: #eef1f6; color: #3b4a6b; }
	.tab.active .n { background: var(--navy); color: white; }
	.who { flex: none; }
	.sep { width: 1px; height: 20px; background: var(--grey-line); margin: 0 8px; flex: none; }
	.new {
		display: inline-flex; align-items: center; gap: 6px; margin-left: 8px; white-space: nowrap;
		border: 1px dashed #aeb9cf; background: white; color: var(--navy); border-radius: 8px;
		padding: 5px 11px; font-size: 12px; font-weight: 600; cursor: pointer;
	}
	.new:hover { background: var(--grey-bg); }

	.bar { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 12px; }
	.search-wrap { flex: 1; min-width: 220px; max-width: 340px; }
	.right { margin-left: auto; display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
	.locked { font-size: 12px; color: var(--grey-text); }
	.count { font-size: 13px; color: var(--grey-text); }

	.segmented { display: flex; gap: 4px; background: #fafafa; border-radius: 8px; padding: 3px; }
	.segmented button {
		background: transparent; border: none; padding: 6px 12px; font-size: 12px; font-weight: 600;
		color: var(--grey-text); border-radius: 6px; cursor: pointer; transition: all .15s;
	}
	.segmented button:hover { color: var(--navy); }
	.segmented button:focus-visible { outline: 2px solid var(--orange); outline-offset: 1px; }
	.segmented button.active { background: white; color: var(--navy); box-shadow: 0 1px 2px rgba(0,0,0,.06); }

	.status-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
	.lbl { font-size: 12px; font-weight: 600; color: var(--grey-text); margin-right: 2px; }
	.chip {
		display: inline-flex; align-items: center; gap: 7px; background: white; color: var(--navy);
		border: 1px solid #c9d2e1; border-radius: 999px; padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
	}
	.chip:hover { border-color: var(--navy); }
	.chip.on { background: var(--navy); border-color: var(--navy); color: white; }
	.chip .c { font-weight: 500; color: var(--grey-text); }
	.chip.on .c { color: #dce3f0; }
	.dot { width: 8px; height: 8px; border-radius: 50%; background: #8a97b3; }
	.dot-in_progress { background: var(--orange); }
	.dot-waiting { background: var(--red); }
	.dot-resolved { background: var(--green); }
	.link { border: none; background: transparent; color: var(--navy); font-size: 12px; font-weight: 600; text-decoration: underline; cursor: pointer; padding: 6px 8px; }

	.strip {
		display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 16px;
		background: var(--yellow-lt); border: 1px solid #f3dda0; border-radius: var(--radius-sm);
		padding: 8px 14px; font-size: 13px; color: #5c3d00;
	}
	.strip .actions { margin-left: auto; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; }
</style>
