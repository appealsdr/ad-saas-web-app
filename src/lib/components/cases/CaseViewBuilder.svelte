<script lang="ts">
	/**
	 * Create or edit a saved view: name, who can see it, filters, columns and the layout it opens in.
	 * A modal side panel (native <dialog>: focus trap, Escape, backdrop). The host saves and closes it;
	 * `onSave` resolves to an error message, or null when saved.
	 */
	import {
		CASE_COLUMNS,
		STATUS_GROUPS,
		type CaseColumnId,
		type CaseView,
		type CaseViewFilters,
		type CaseViewInput,
		type StatusGroup
	} from '$lib/cases/case-views';
	import type { CaseViewMode } from '$lib/cases/case-list';
	import type { ExactStatusOption } from '$lib/cases/case-status';

	/** The view being edited; null = a new view. */
	export let editing: CaseView | null = null;
	/** Starting values for a new view (e.g. the current unsaved filters). */
	export let initial: Partial<CaseViewInput> = {};
	export let serviceOptions: string[] = [];
	/** Exact Salesforce statuses to offer for the chosen status groups (all groups when none). */
	export let exactStatusOptionsFor: (groups: StatusGroup[], selected: string[]) => ExactStatusOption[] = () => [];
	export let countFor: (filters: CaseViewFilters) => number = () => 0;
	export let onSave: (input: CaseViewInput) => Promise<string | null>;
	export let onDelete: (() => Promise<string | null>) | null = null;
	export let onClose: () => void;

	const start = editing ?? initial;
	let name = editing?.name ?? initial.name ?? '';
	let scope: 'personal' | 'shared' = editing ? (editing.kind === 'shared' ? 'shared' : 'personal') : (initial.scope ?? 'personal');
	let recordTypes: string[] = [...(start.recordTypes ?? [])];
	let statuses: StatusGroup[] = [...(start.statuses ?? [])];
	let sfStatuses: string[] = [...(start.sfStatuses ?? [])];
	let columns: CaseColumnId[] = [...(start.columns ?? CASE_COLUMNS.map((c) => c.id))];
	let layout: CaseViewMode = editing?.layout ?? initial.layout ?? 'table';

	let saving = false;
	let confirmDelete = false;
	let error: string | null = null;

	$: count = countFor({ recordTypes, statuses, sfStatuses });
	$: exactOptions = exactStatusOptionsFor(statuses.length ? statuses : STATUS_GROUPS.map((g) => g.id), sfStatuses);
	$: nameMissing = name.trim() === '';

	function flip<T>(list: T[], v: T): T[] {
		return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
	}

	async function save() {
		if (saving) return;
		if (nameMissing) {
			error = 'Give the view a name.';
			return;
		}
		saving = true;
		error = null;
		error = await onSave({ name, scope, recordTypes, statuses, sfStatuses, columns, layout });
		saving = false;
	}
	async function remove() {
		if (!onDelete || saving) return;
		saving = true;
		error = null;
		error = await onDelete();
		saving = false;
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
	aria-labelledby="view-builder-title"
	on:cancel|preventDefault={() => !saving && onClose()}
	on:click={(e) => e.target === e.currentTarget && !saving && onClose()}
>
	<form on:submit|preventDefault={save}>
		<header>
			<div>
				<h3 id="view-builder-title">{editing ? 'Edit view' : 'New view'}</h3>
				<p class="sub">Choose what this view shows and how it looks.</p>
			</div>
			<button type="button" class="x" aria-label="Close" disabled={saving} on:click={onClose}>×</button>
		</header>

		<div class="body">
			<div class="field">
				<label for="view-name">View name</label>
				<input id="view-name" class="form-control" type="text" maxlength="60" placeholder="e.g. Suspensions awaiting client" bind:value={name} />
			</div>

			<fieldset>
				<legend>Who can see it</legend>
				<div class="cards">
					<label class="card-opt" class:on={scope === 'personal'}>
						<input type="radio" name="scope" value="personal" bind:group={scope} />
						<span class="t">Only me</span><span class="h">Private to your login</span>
					</label>
					<label class="card-opt" class:on={scope === 'shared'}>
						<input type="radio" name="scope" value="shared" bind:group={scope} />
						<span class="t">Everyone in my account</span><span class="h">Shared with your team</span>
					</label>
				</div>
			</fieldset>

			<fieldset>
				<legend>Filters</legend>
				<p class="hint">Pick several values in a group to match any of them. Groups combine with “and”. Leave a group empty to include everything.</p>
				<div class="sub-label" id="lbl-service">Service</div>
				<div class="pills" role="group" aria-labelledby="lbl-service">
					{#each serviceOptions as s (s)}
						<label class="pill" class:on={recordTypes.includes(s)}>
							<input type="checkbox" checked={recordTypes.includes(s)} on:change={() => (recordTypes = flip(recordTypes, s))} />{s}
						</label>
					{:else}
						<span class="hint">No services found yet.</span>
					{/each}
				</div>
				<div class="sub-label" id="lbl-status">Status</div>
				<div class="pills" role="group" aria-labelledby="lbl-status">
					{#each STATUS_GROUPS as g (g.id)}
						<label class="pill" class:on={statuses.includes(g.id)}>
							<input type="checkbox" checked={statuses.includes(g.id)} on:change={() => (statuses = flip(statuses, g.id))} />{g.label}
						</label>
					{/each}
				</div>
				<div class="sub-label" id="lbl-exact-status">Detailed status</div>
				<p class="hint">The exact case status, for a narrower view than the groups above. Leave empty to include every status in the chosen groups.</p>
				{#each exactOptions as o (o.group)}
					<div class="pills" role="group" aria-label="Detailed status: {o.label}">
						<span class="pill-group">{o.label}</span>
						{#each o.statuses as st (st)}
							<label class="pill" class:on={sfStatuses.includes(st)}>
								<input type="checkbox" checked={sfStatuses.includes(st)} on:change={() => (sfStatuses = flip(sfStatuses, st))} />{st}
							</label>
						{/each}
					</div>
				{/each}
			</fieldset>

			<fieldset>
				<legend>Columns</legend>
				<p class="hint">Show only what matters for these cases.</p>
				<div class="pills">
					{#each CASE_COLUMNS as c (c.id)}
						<label class="pill" class:on={columns.includes(c.id)} class:locked={c.id === 'number'}>
							<input
								type="checkbox"
								checked={columns.includes(c.id)}
								disabled={c.id === 'number'}
								on:change={() => (columns = flip(columns, c.id))}
							/>{c.label}
						</label>
					{/each}
				</div>
			</fieldset>

			<fieldset>
				<legend>Opens as</legend>
				<div class="pills">
					<label class="pill" class:on={layout === 'table'}><input type="radio" name="layout" value="table" bind:group={layout} />Table</label>
					<label class="pill" class:on={layout === 'split'}><input type="radio" name="layout" value="split" bind:group={layout} />Split</label>
				</div>
			</fieldset>
		</div>

		<footer>
			{#if error}<div class="alert alert-error" role="alert">{error}</div>{/if}
			<div class="row">
				<span class="count"><strong>{count}</strong> case{count === 1 ? '' : 's'} match</span>
				{#if onDelete}
					{#if confirmDelete}
						<button type="button" class="btn btn-outline" disabled={saving} on:click={() => (confirmDelete = false)}>Keep view</button>
						<button type="button" class="btn btn-danger" data-mutates disabled={saving} on:click={remove}>Delete view</button>
					{:else}
						<button type="button" class="link-danger" disabled={saving} on:click={() => (confirmDelete = true)}>Delete</button>
					{/if}
				{/if}
				{#if !confirmDelete}
					<button type="button" class="btn btn-outline" disabled={saving} on:click={onClose}>Cancel</button>
					<button type="submit" class="btn btn-primary" data-mutates disabled={saving}>{saving ? 'Saving…' : 'Save view'}</button>
				{/if}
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
	.x { width: 36px; height: 36px; border: none; border-radius: 8px; background: var(--grey-bg); font-size: 22px; line-height: 1; color: var(--navy); cursor: pointer; }
	.body { flex: 1; overflow-y: auto; padding: 20px 24px; display: flex; flex-direction: column; gap: 22px; }
	.field label, legend { display: block; font-size: 12px; font-weight: 700; color: var(--grey-text); margin-bottom: 8px; padding: 0; }
	fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
	fieldset + fieldset { border-top: 1px solid var(--grey-line); padding-top: 18px; }
	.hint { margin: 0 0 12px; font-size: 12px; color: var(--grey-text); }
	.sub-label { font-size: 12px; font-weight: 600; color: var(--grey-text); margin: 4px 0 8px; }
	.cards { display: flex; gap: 8px; flex-wrap: wrap; }
	.card-opt { flex: 1 1 180px; display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border: 1px solid #c9d2e1; border-radius: 10px; cursor: pointer; }
	.card-opt.on { border-color: var(--navy); background: var(--navy); color: white; }
	.card-opt .t { font-size: 13px; font-weight: 600; }
	.card-opt .h { font-size: 12px; opacity: .85; }
	.pills { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
	.pill { display: inline-flex; align-items: center; border: 1px solid #c9d2e1; border-radius: 999px; padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer; background: white; color: var(--navy); }
	.pill.on { background: var(--navy); border-color: var(--navy); color: white; }
	.pill.locked { opacity: .7; cursor: default; }
	.pill-group { flex-basis: 100%; font-size: 11px; font-weight: 700; color: var(--grey-text); }
	.pills:has(.pill-group) { margin-bottom: 10px; }
	.card-opt input, .pill input { position: absolute; opacity: 0; pointer-events: none; }
	.card-opt:focus-within, .pill:focus-within { outline: 2px solid var(--orange); outline-offset: 2px; }
	footer { border-top: 1px solid var(--grey-line); padding: 16px 24px; background: #fafbfd; }
	footer .alert { margin-bottom: 12px; }
	.row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
	.count { flex: 1; font-size: 13px; color: var(--grey-text); min-width: 120px; }
	.count strong { color: var(--navy); }
	.link-danger { border: none; background: transparent; color: #b42318; font-size: 13px; font-weight: 600; cursor: pointer; padding: 8px 10px; }
</style>
