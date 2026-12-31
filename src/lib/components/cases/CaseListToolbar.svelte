<script lang="ts">
	/**
	 * Cases header bar, shared by both layouts: view tabs (standard + saved), search, Service and
	 * Detailed status (exact Salesforce status) filters, status chips, layout switch and counts.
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
	import { emptyGroupCounts, type ExactStatusOption } from '$lib/cases/case-status';
	import CaseExactStatusFilter from './CaseExactStatusFilter.svelte';
	import CaseServiceFilter from './CaseServiceFilter.svelte';

	export let views: CaseView[] = [];
	export let activeView: CaseView;
	/** Cases per view id (no search applied). */
	export let viewCounts: Record<string, number> = {};
	export let filters: CaseViewFilters = { recordTypes: [], statuses: [], sfStatuses: [] };
	export let serviceOptions: string[] = [];
	/** Exact Salesforce statuses on offer, under their badge. */
	export let exactStatusOptions: ExactStatusOption[] = [];
	export let statusCounts: Record<StatusGroup, number> = emptyGroupCounts();

	export let query = '';
	export let view: CaseViewMode = 'table';
	export let shownCount = 0;
	export let totalCount = 0;
	export let storesTotal = 0;

	export let onSearch: (query: string) => void = () => {};
	export let onView: (view: CaseViewMode) => void = () => {};
	export let onSelectView: (id: string) => void = () => {};
	export let onNewView: () => void = () => {};
	export let onEditView: () => void = () => {};
	export let onToggleStatus: (group: StatusGroup) => void = () => {};
	export let onClearStatus: () => void = () => {};
	export let onServices: (types: string[]) => void = () => {};
	export let onExactStatuses: (statuses: string[]) => void = () => {};
	/** Priority values to filter by; empty hides the group. */
	export let priorityChips: readonly string[] = [];
	export let priorityCounts: Record<string, number> = {};
	export let priorities: readonly string[] = [];
	export let onTogglePriority: (priority: string) => void = () => {};
	/** Opens the Export dialog; null hides the button. */
	export let onExport: (() => void) | null = null;

	/** Assignee filter: all | me | others | <contact id>. Hidden when there is only one person to pick. */
	export let assignee = 'all';
	export let assigneePeople: { id: string; name: string }[] = [];
	export let assigneeCounts: { me: number; others: number } = { me: 0, others: 0 };
	export let showAssignee = false;
	export let onAssignee: (value: string) => void = () => {};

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
			placeholder="Search cases and messages…"
			aria-label="Search cases"
			value={query}
			on:input={(e) => onSearch(e.currentTarget.value)}
		/>
	</div>
	{#if showAssignee}
		<label class="assignee">
			<span class="lbl">Assigned to</span>
			<select class="form-control" value={assignee} on:change={(e) => onAssignee(e.currentTarget.value)} aria-label="Filter by assignee">
				<option value="all">Everyone</option>
				<option value="me">Me ({assigneeCounts.me})</option>
				<option value="others">Delegated to others ({assigneeCounts.others})</option>
				{#each assigneePeople as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
			</select>
		</label>
	{/if}
	<CaseServiceFilter options={serviceOptions} selected={filters.recordTypes} onChange={onServices} />
	<CaseExactStatusFilter options={exactStatusOptions} selected={filters.sfStatuses} onChange={onExactStatuses} />
	<div class="right">
		{#if activeView.editable}
			<button type="button" class="btn btn-outline btn-sm" on:click={onEditView}>Edit view</button>
		{:else if activeView.kind === 'system'}
			<span class="locked">Standard view</span>
		{/if}
		{#if onExport}
			<button type="button" class="btn btn-outline btn-sm export" disabled={shownCount === 0} on:click={onExport}>
				<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 10l5 5 5-5M5 20h14" /></svg>
				Export
			</button>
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
	{#if priorityChips.length > 0}
		<div class="priority-group" role="group" aria-label="Filter by priority">
			<span class="lbl">Priority</span>
			{#each priorityChips as p (p)}
				<button type="button" class="chip" class:on={priorities.includes(p)} aria-pressed={priorities.includes(p)} on:click={() => onTogglePriority(p)}>
					{#if p.toLowerCase() === 'high'}<span class="flag" aria-hidden="true">⚑</span>{/if}{p}<span class="c">{priorityCounts[p] ?? 0}</span>
				</button>
			{/each}
		</div>
	{/if}
</div>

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
	.assignee { display: inline-flex; align-items: center; gap: 6px; }
	.assignee select { width: auto; min-width: 150px; padding: 6px 8px; font-size: 12px; }
	.locked { font-size: 12px; color: var(--grey-text); }
	.export { display: inline-flex; align-items: center; gap: 6px; }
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
	.priority-group { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-left: 16px; padding-left: 16px; border-left: 1px solid var(--grey-line); }
	.flag { color: var(--red); }
	.chip.on .flag { color: white; }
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
	/* Same colours as the status badges (STATUS_GROUPS in $lib/cases/case-status). */
	.dot-in_progress { background: var(--orange); }
	.dot-waiting_client { background: var(--red); }
	.dot-waiting_amazon { background: var(--blue); }
	.dot-closed { background: var(--green); }
	.link { border: none; background: transparent; color: var(--navy); font-size: 12px; font-weight: 600; text-decoration: underline; cursor: pointer; padding: 6px 8px; }

	.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; }
</style>
