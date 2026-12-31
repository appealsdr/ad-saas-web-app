<script lang="ts">
	/** The full Cases table. Rows open the canonical case page. */
	import AmazonRef from '$lib/components/cases/AmazonRef.svelte';
	import { goto } from '$app/navigation';
	import CaseStatusBadge from './CaseStatusBadge.svelte';
	import CaseStepsCell from './CaseStepsCell.svelte';
	import PriorityPicker from './PriorityPicker.svelte';
	import { canonicalCaseHref, caseTitle, fmtDateShort, type IssueRow } from '$lib/cases/case-list';
	import { isClosedCase, isWaitingOnClientCase } from '$lib/cases/case-status';
	import { ALL_COLUMNS, CASE_COLUMNS, type CaseColumnId } from '$lib/cases/case-views';

	export let cases: IssueRow[] = [];
	/** Columns to show, in the table's fixed order. Defaults to all. */
	export let columns: readonly CaseColumnId[] = ALL_COLUMNS;
	/** Extra trailing column: who each case is assigned to. */
	export let showAssignee = false;
	/** Case remembered from the split view; highlighted only. */
	export let selectedId: string | null = null;
	/** Rows ticked for export. null = no checkbox column. */
	export let checked: ReadonlySet<string> | null = null;
	export let onCheck: (id: string, on: boolean) => void = () => {};
	export let onCheckAll: (on: boolean) => void = () => {};
	/** Priority values the client can pick; empty = read only. */
	export let priorityOptions: readonly string[] = [];
	export let onPriorityChanged: () => Promise<unknown> = async () => {};

	$: shown = CASE_COLUMNS.filter((c) => columns.includes(c.id));
	$: checkedCount = checked ? cases.filter((c) => checked.has(c.Id)).length : 0;
	$: allChecked = cases.length > 0 && checkedCount === cases.length;

	/** `indeterminate` is a DOM property only. */
	function indeterminate(node: HTMLInputElement, value: boolean) {
		node.indeterminate = value;
		return { update: (v: boolean) => (node.indeterminate = v) };
	}

	function openRow(c: IssueRow) {
		const href = canonicalCaseHref(c); // null: the SF Case exists but its store isn't local
		if (href) goto(href);
	}
</script>

<div class="card">
	<table class="data-table">
		<thead>
			<tr>
				{#if checked}
					<th class="check">
						<input
							type="checkbox"
							aria-label={allChecked ? 'Deselect all cases' : 'Select all cases'}
							checked={allChecked}
							use:indeterminate={checkedCount > 0 && !allChecked}
							on:change={(e) => onCheckAll(e.currentTarget.checked)}
						/>
					</th>
				{/if}
				{#each shown as col (col.id)}
					<th>{col.label}</th>
				{/each}
				{#if showAssignee}<th>Assigned to</th>{/if}
			</tr>
		</thead>
		<tbody>
			{#each cases as c (c.Id)}
				{@const href = canonicalCaseHref(c)}
				<tr
					class:clickable={!!href}
					class:row-waiting={isWaitingOnClientCase(c)}
					class:selected={c.Id === selectedId}
					class:checked={checked?.has(c.Id)}
					aria-current={c.Id === selectedId ? 'true' : undefined}
					on:click={() => openRow(c)}
				>
					{#if checked}
						<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
						<td class="check" on:click|stopPropagation>
							<label>
								<input
									type="checkbox"
									aria-label={`Select case ${c.CaseNumber}`}
									checked={checked.has(c.Id)}
									on:change={(e) => onCheck(c.Id, e.currentTarget.checked)}
								/>
							</label>
						</td>
					{/if}
					{#each shown as col (col.id)}
						{#if col.id === 'number'}
							<td class="case-num">
								{#if href}
									<a class="case-link" {href} data-sveltekit-preload-data="off" on:click|stopPropagation>{c.CaseNumber}</a>
								{:else}
									{c.CaseNumber}
								{/if}
							</td>
						{:else if col.id === 'subject'}
							<td class="subject">
								{caseTitle(c) ?? '—'}
								<CaseStepsCell steps={c.steps} closed={isClosedCase(c)} />
							</td>
						{:else if col.id === 'orderId'}
							<td class="ref"><AmazonRef kind="order" value={c.orderId} marketplaces={c.storeMarketplaces} /></td>
						{:else if col.id === 'asin'}
							<td class="ref"><AmazonRef kind="asin" value={c.asin} marketplaces={c.storeMarketplaces} /></td>
						{:else if col.id === 'service'}
							<td>{c.recordTypeName ?? '—'}</td>
						{:else if col.id === 'status'}
							<td><CaseStatusBadge status={c.Status} isClosed={c.isClosed} /></td>
						{:else if col.id === 'priority'}
							<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_noninteractive_element_interactions -->
							<td class="priority-cell" on:click|stopPropagation>
								<PriorityPicker item={c} options={priorityOptions} onChanged={onPriorityChanged} />
							</td>
						{:else if col.id === 'opened'}
							<td>{fmtDateShort(c.CreatedDate)}</td>
						{:else if col.id === 'modified'}
							<td>{fmtDateShort(c.LastModifiedDate)}</td>
						{:else if col.id === 'store'}
							<td>
								{#if c.localStoreId && c.storeName}
									<a class="store-link"
										href={`/stores/${c.localStoreId}`}
										on:click|stopPropagation
									>{c.storeName}</a>
								{:else}
									<span class="store-orphan">Unlinked store</span>
								{/if}
							</td>
						{/if}
					{/each}
					{#if showAssignee}<td>{c.assigneeName ?? '—'}</td>{/if}
				</tr>
			{/each}
		</tbody>
	</table>
</div>

<style>
	.card {
		background: white; border: 1px solid var(--grey-line);
		border-radius: var(--radius); overflow-x: auto; padding: 0;
	}
	.data-table { width: 100%; border-collapse: collapse; font-size: 13px; }
	.data-table thead th {
		text-align: left; padding: 10px 14px; font-size: 11px;
		font-weight: 700; text-transform: uppercase; letter-spacing: .05em;
		color: var(--grey-text); border-bottom: 1px solid var(--grey-line);
		background: #fafafa;
	}
	.data-table tbody tr { border-bottom: 1px solid var(--grey-line); transition: background-color .12s; }
	.data-table tbody tr:last-child { border-bottom: none; }
	.data-table tbody tr.clickable { cursor: pointer; }
	.data-table tbody tr.clickable:hover { background: #fafafa; }
	.data-table tbody tr.row-waiting { border-left: 3px solid #b91c1c; background: #fef2f2; }
	.data-table tbody tr.row-waiting:hover { background: #fee2e2; }
	.data-table tbody tr.selected { box-shadow: inset 3px 0 0 var(--orange); }
	.data-table td { padding: 12px 14px; vertical-align: middle; }
	.data-table .check { width: 1%; padding: 0 0 0 6px; }
	.data-table .check label { display: flex; align-items: center; justify-content: center; width: 32px; height: 40px; cursor: pointer; }
	.data-table .check input { width: 15px; height: 15px; margin: 0; cursor: pointer; accent-color: var(--navy); }
	.data-table thead .check input { display: block; margin: 0 auto; }
	.data-table tbody tr.checked { background: #f3f6fc; }

	.case-num {
		font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
		font-weight: 600;
	}
	.ref { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; white-space: nowrap; }
	.priority-cell { white-space: nowrap; }
	.case-link { color: inherit; text-decoration: none; }
	.case-link:hover { text-decoration: underline; }
	.subject {
		font-weight: 500; color: var(--navy); max-width: 320px; overflow-wrap: anywhere;
	}
	.store-link {
		color: var(--orange); text-decoration: none; font-weight: 600;
	}
	.store-link:hover { text-decoration: underline; }
	.store-orphan { color: var(--grey-text); font-style: italic; }
</style>
