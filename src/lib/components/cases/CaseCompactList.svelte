<script lang="ts">
	/**
	 * Split view's list: Case #, Subject, Store, Service, Priority and Status, plus what's still
	 * outstanding on the case (as in the table). Each selectable case is a link (Enter
	 * selects; Up/Down move between cases). Cases without a local store are shown but
	 * can't be selected.
	 */
	import CaseStatusBadge from './CaseStatusBadge.svelte';
	import CaseStepsCell from './CaseStepsCell.svelte';
	import PriorityPicker from './PriorityPicker.svelte';
	import { caseTitle, type IssueRow } from '$lib/cases/case-list';
	import { isClosedCase } from '$lib/cases/case-status';

	export let cases: IssueRow[] = [];
	export let selectedId: string | null = null;
	export let hrefFor: (caseId: string) => string;
	/** Priority values the client can pick; empty = read only. */
	export let priorityOptions: readonly string[] = [];
	export let onPriorityChanged: () => Promise<unknown> = async () => {};

	/** A picker cannot sit inside the row's link, so an editable row shows it on a line below. */
	$: canPick = (c: IssueRow) => priorityOptions.length > 0 && !!c.localStoreId && !isClosedCase(c);

	let listEl: HTMLUListElement;

	function onKeydown(e: KeyboardEvent) {
		if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
		const links = [...listEl.querySelectorAll<HTMLAnchorElement>('a.row')];
		const at = links.indexOf(e.target as HTMLAnchorElement);
		if (at < 0) return;
		e.preventDefault();
		links[at + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
	}
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<ul class="list" bind:this={listEl} on:keydown={onKeydown} aria-label="Cases" data-sveltekit-preload-data="off">
	{#each cases as c (c.Id)}
		<li class:selected={c.Id === selectedId}>
			{#if c.localStoreId}
				<a
					class="row"
					class:selected={c.Id === selectedId}
					href={hrefFor(c.Id)}
					aria-current={c.Id === selectedId ? 'true' : undefined}
					data-sveltekit-noscroll
					data-sveltekit-keepfocus
				>
					<span class="num">{c.CaseNumber}</span>
					<span class="service">{c.recordTypeName ?? '—'}</span>
					<span class="subject" title={caseTitle(c) ?? undefined}>{caseTitle(c) ?? '—'}</span>
					<CaseStepsCell steps={c.steps} closed={isClosedCase(c)} />
					<span class="store">{c.storeName ?? '—'}</span>
					{#if c.Priority && !canPick(c)}<span class="priority" class:high={c.Priority.toLowerCase() === 'high'}>{c.Priority} priority</span>{/if}
					<span class="status"><CaseStatusBadge status={c.Status} isClosed={c.isClosed} /></span>
				</a>
				{#if canPick(c)}
					<div class="pick">
						<span>Priority</span>
						<PriorityPicker item={c} options={priorityOptions} onChanged={onPriorityChanged} />
					</div>
				{/if}
			{:else}
				<div class="row disabled">
					<span class="num">{c.CaseNumber}</span>
					<span class="service">{c.recordTypeName ?? '—'}</span>
					<span class="subject" title={caseTitle(c) ?? undefined}>{caseTitle(c) ?? '—'}</span>
					<CaseStepsCell steps={c.steps} closed={isClosedCase(c)} />
					<span class="store orphan">Unlinked store</span>
					{#if c.Priority}<span class="priority" class:high={c.Priority.toLowerCase() === 'high'}>{c.Priority} priority</span>{/if}
					<span class="status"><CaseStatusBadge status={c.Status} isClosed={c.isClosed} /></span>
				</div>
			{/if}
		</li>
	{/each}
</ul>

<style>
	.list { list-style: none; margin: 0; padding: 0; }
	li { border-bottom: 1px solid var(--grey-line); }
	li.selected { background: var(--orange-lt); }
	.pick { display: flex; align-items: center; gap: 8px; padding: 0 16px 10px 19px; font-size: 12px; color: var(--grey-text); }
	.row {
		/* Wraps rather than squeezes: the list pane is only a quarter of the screen. */
		display: flex; flex-wrap: wrap; gap: 2px 10px;
		padding: 10px 16px; font-size: 13px; color: var(--navy); text-decoration: none;
		border-left: 3px solid transparent;
	}
	a.row:hover { background: var(--grey-bg); }
	a.row:focus-visible { outline: 2px solid var(--orange); outline-offset: -2px; }
	.row.selected, a.row.selected:hover { background: var(--orange-lt); border-left-color: var(--orange); }
	.row.disabled { cursor: default; color: var(--grey-text); }
	.num { flex: 0 0 auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 600; }
	.service { flex: 1 1 110px; min-width: 0; font-size: 12px; color: var(--grey-text); text-align: right; overflow-wrap: anywhere; }
	.subject, .store { min-width: 0; overflow-wrap: anywhere; }
	.subject { flex-basis: 100%; }
	/* Outstanding items take their own line under the subject. */
	.row :global(.todo) { flex-basis: 100%; margin: 0 0 2px; }
	.subject {
		font-weight: 500; display: -webkit-box; -webkit-box-orient: vertical;
		-webkit-line-clamp: 2; line-clamp: 2; overflow: hidden;
	}
	.store { flex: 1 1 110px; align-self: center; font-size: 12px; color: var(--grey-text); }
	.priority { align-self: center; margin-left: auto; font-size: 12px; color: var(--grey-text); white-space: nowrap; }
	.priority.high { color: #b91c1c; font-weight: 700; }
	.status { align-self: center; margin-left: auto; }
	.priority + .status { margin-left: 0; }
	.orphan { font-style: italic; }
</style>
