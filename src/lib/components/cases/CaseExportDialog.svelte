<script lang="ts">
	/**
	 * Export the current Cases view: format, which records (all in the view, or only the
	 * ticked ones) and which columns. A modal side panel like the view builder. The host
	 * runs the export; `onExport` resolves to an error message, or null when done.
	 */
	import { CASE_COLUMNS, type CaseColumnId, type CaseView } from '$lib/cases/case-views';
	import { EXPORT_FORMATS, normalizeColumns, type ExportChoice, type ExportFormat } from '$lib/cases/case-export';

	export let view: CaseView;
	/** Cases in the view, filters and search applied. */
	export let viewCount = 0;
	/** Ticked cases among them. */
	export let checkedCount = 0;
	/** The current layout shows checkboxes (Table). */
	export let canCheck = true;
	export let initialFormat: ExportFormat = 'pdf';
	export let onExport: (choice: ExportChoice) => Promise<string | null>;
	export let onClose: () => void;

	let format: ExportFormat = initialFormat;
	let records: 'all' | 'checked' = checkedCount > 0 ? 'checked' : 'all';
	let columns: CaseColumnId[] = normalizeColumns(view.columns);
	let saveColumns = false;
	let busy = false;
	let error: string | null = null;

	$: viewColumns = normalizeColumns(view.columns);
	$: changed = columns.length !== viewColumns.length || columns.some((c) => !viewColumns.includes(c));
	$: if (!changed) saveColumns = false;
	$: count = records === 'checked' ? checkedCount : viewCount;

	function flip(c: CaseColumnId) {
		columns = normalizeColumns(columns.includes(c) ? columns.filter((x) => x !== c) : [...columns, c]);
	}

	async function submit() {
		if (busy || count === 0) return;
		busy = true;
		error = null;
		error = await onExport({ format, columns, selectedOnly: records === 'checked', saveColumns: saveColumns && changed });
		busy = false;
	}

	/** A native modal dialog, opened on mount and closed (focus returned) on destroy. */
	function modal(node: HTMLDialogElement) {
		const returnTo = document.activeElement as HTMLElement | null;
		node.showModal();
		return {
			destroy() {
				node.close();
				returnTo?.focus?.();
			}
		};
	}
</script>

<dialog
	use:modal
	aria-labelledby="export-title"
	on:cancel|preventDefault={() => !busy && onClose()}
	on:click={(e) => e.target === e.currentTarget && !busy && onClose()}
>
	<form on:submit|preventDefault={submit}>
		<header>
			<div>
				<h3 id="export-title">Export cases</h3>
				<p class="sub">From <strong>{view.name}</strong>, with its filters and search applied.</p>
			</div>
			<button type="button" class="x" aria-label="Close" disabled={busy} on:click={onClose}>×</button>
		</header>

		<div class="body">
			<fieldset>
				<legend>Format</legend>
				<div class="cards">
					{#each EXPORT_FORMATS as f (f.id)}
						<label class="card-opt" class:on={format === f.id}>
							<input type="radio" name="format" value={f.id} bind:group={format} />
							<span class="t">{f.label}</span><span class="h">{f.hint}</span>
						</label>
					{/each}
				</div>
			</fieldset>

			<fieldset>
				<legend>Records</legend>
				<div class="cards">
					<label class="card-opt" class:on={records === 'all'}>
						<input type="radio" name="records" value="all" bind:group={records} />
						<span class="t">All cases in the view</span><span class="h">{viewCount} case{viewCount === 1 ? '' : 's'}</span>
					</label>
					<label class="card-opt" class:on={records === 'checked'} class:off={checkedCount === 0}>
						<input type="radio" name="records" value="checked" disabled={checkedCount === 0} bind:group={records} />
						<span class="t">Only selected cases</span><span class="h">{checkedCount} selected</span>
					</label>
				</div>
				{#if checkedCount === 0}
					<p class="hint">
						{canCheck ? 'Tick cases in the table to export only those.' : 'Switch to Table to tick the cases you want.'}
					</p>
				{/if}
			</fieldset>

			<fieldset>
				<legend>Columns</legend>
				<p class="hint">Starts with the columns this view shows. Case # is always included.</p>
				<div class="pills">
					{#each CASE_COLUMNS as c (c.id)}
						<label class="pill" class:on={columns.includes(c.id)} class:locked={c.id === 'number'}>
							<input type="checkbox" checked={columns.includes(c.id)} disabled={c.id === 'number'} on:change={() => flip(c.id)} />{c.label}
						</label>
					{/each}
				</div>
				{#if changed}
					<div class="col-actions">
						<button type="button" class="link" on:click={() => (columns = viewColumns)}>Use the view's columns</button>
						{#if view.editable}
							<label class="save">
								<input type="checkbox" bind:checked={saveColumns} data-mutates />
								Also show these columns in “{view.name}”
							</label>
						{/if}
					</div>
				{/if}
			</fieldset>
		</div>

		<footer>
			{#if error}<div class="alert alert-error" role="alert">{error}</div>{/if}
			<div class="row">
				<span class="count"><strong>{count}</strong> case{count === 1 ? '' : 's'} · {columns.length} column{columns.length === 1 ? '' : 's'}</span>
				<button type="button" class="btn btn-outline" disabled={busy} on:click={onClose}>Cancel</button>
				<button type="submit" class="btn btn-primary" disabled={busy || count === 0}>{busy ? 'Preparing…' : 'Export'}</button>
			</div>
		</footer>
	</form>
</dialog>

<style>
	dialog {
		position: fixed; inset: 0 0 0 auto; margin: 0; height: 100dvh; max-height: 100dvh;
		width: min(480px, 100vw); max-width: 100vw; padding: 0; border: 0; border-radius: 0;
		background: white; color: var(--navy); box-shadow: -8px 0 32px rgba(27, 43, 75, .2);
	}
	dialog::backdrop { background: rgba(17, 29, 51, .4); }
	form { display: flex; flex-direction: column; height: 100%; }
	header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 20px 24px; border-bottom: 1px solid var(--grey-line); }
	h3 { margin: 0; font-size: 18px; font-weight: 700; }
	.sub { margin: 2px 0 0; font-size: 12px; color: var(--grey-text); }
	.sub strong { color: var(--navy); }
	.x { width: 36px; height: 36px; border: none; border-radius: 8px; background: var(--grey-bg); font-size: 22px; line-height: 1; color: var(--navy); cursor: pointer; }
	.body { flex: 1; overflow-y: auto; padding: 20px 24px; display: flex; flex-direction: column; gap: 22px; }
	legend { display: block; font-size: 12px; font-weight: 700; color: var(--grey-text); margin-bottom: 8px; padding: 0; }
	fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
	fieldset + fieldset { border-top: 1px solid var(--grey-line); padding-top: 18px; }
	.hint { margin: 10px 0 0; font-size: 12px; color: var(--grey-text); }
	legend + .hint { margin: 0 0 12px; }
	.cards { display: flex; gap: 8px; flex-wrap: wrap; }
	.card-opt { position: relative; flex: 1 1 120px; display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border: 1px solid #c9d2e1; border-radius: 10px; cursor: pointer; }
	.card-opt.on { border-color: var(--navy); background: var(--navy); color: white; }
	.card-opt.off { opacity: .5; cursor: not-allowed; }
	.card-opt .t { font-size: 13px; font-weight: 600; }
	.card-opt .h { font-size: 12px; opacity: .85; }
	.pills { display: flex; flex-wrap: wrap; gap: 6px; }
	.pill { position: relative; display: inline-flex; align-items: center; border: 1px solid #c9d2e1; border-radius: 999px; padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer; background: white; color: var(--navy); }
	.pill.on { background: var(--navy); border-color: var(--navy); color: white; }
	.pill.locked { opacity: .7; cursor: default; }
	.card-opt input, .pill input { position: absolute; opacity: 0; pointer-events: none; }
	.card-opt:focus-within, .pill:focus-within { outline: 2px solid var(--orange); outline-offset: 2px; }
	.col-actions { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; margin-top: 12px; }
	.link { border: none; background: transparent; color: var(--navy); font-size: 12px; font-weight: 600; text-decoration: underline; cursor: pointer; padding: 0; }
	.save { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--navy); cursor: pointer; }
	.save input { width: 15px; height: 15px; margin: 0; accent-color: var(--navy); }
	footer { border-top: 1px solid var(--grey-line); padding: 16px 24px; background: #fafbfd; }
	footer .alert { margin-bottom: 12px; }
	.row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
	.count { flex: 1; font-size: 13px; color: var(--grey-text); min-width: 120px; }
	.count strong { color: var(--navy); }
</style>
