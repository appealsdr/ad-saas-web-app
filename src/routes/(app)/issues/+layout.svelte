<script lang="ts">
	/**
	 * Account-wide Cases: view tabs (standard + saved), search, filters, and the
	 * Table / Split layouts. `v` (saved view), `status` / `types` / `sfstatus` (unsaved
	 * filter changes), `view` (layout) and `q` live in the URL; only the last explicit
	 * layout choice is remembered (localStorage).
	 *
	 * The visible list is always derived from the latest server data. In split view
	 * the selected case is the child route, and this layout moves it when it drops
	 * out of the visible list.
	 */
	import { onMount, onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { browser } from '$app/environment';
	import { goto, invalidate } from '$app/navigation';
	import { page, navigating } from '$app/stores';
	import Topbar from '$components/layout/Topbar.svelte';
	import CaseListToolbar from '$components/cases/CaseListToolbar.svelte';
	import CaseListStatus from '$components/cases/CaseListStatus.svelte';
	import CaseViewBuilder from '$components/cases/CaseViewBuilder.svelte';
	import CaseExportDialog from '$components/cases/CaseExportDialog.svelte';
	import CaseTable from '$components/cases/CaseTable.svelte';
	import CaseCompactList from '$components/cases/CaseCompactList.svelte';
	import CaseSplitShell from '$components/cases/CaseSplitShell.svelte';
	import {
		caseListHref,
		describeListChange,
		parseViewMode,
		readStoredView,
		reconcileSelection,
		resolveViewMode,
		writeStoredView,
		assigneeOptions,
		filterByAssignee,
		filterByPriority,
		parsePriorities,
		type CaseViewMode,
		type IssueRow
	} from '$lib/cases/case-list';
	import { exactStatusOptions, normalizeExactStatuses } from '$lib/cases/case-status';
	import {
		allViews,
		applyFilters,
		availableStatuses,
		countByStatusGroup,
		countForFilters,
		effectiveFilters,
		findView,
		normalizeDraft,
		parseDraft,
		recordTypeOptions,
		resolveViewId,
		toggleStatus,
		type CaseView,
		type CaseViewDraft,
		type CaseViewFilters,
		type CaseViewInput,
		type StatusGroup
	} from '$lib/cases/case-views';
	import { createCaseTextSearch } from '$lib/cases/text-search';
	import { ISSUES_DEPENDENCY, startVisiblePolling, watchFocusRevalidation } from '$lib/cases/refresh';
	import { refreshAfterCaseMutation, refreshCaseData } from '$lib/cases/refresh-client';
	import { exportFormat, exportListQuery, hasDateRanges, type ExportChoice, type ExportFormat } from '$lib/cases/case-export';
	import { browserTimeZone, downloadCaseExport } from '$lib/cases/case-export-client';
	import type { LayoutData } from './$types';

	export let data: LayoutData;

	const CASE_ROUTE = '/(app)/issues/[caseId]';
	const IN_PLACE = { noScroll: true, keepFocus: true } as const;
	const REPLACE = { ...IN_PLACE, replaceState: true } as const;
	const storage = () => localStorage;

	let mounted = false;
	let narrow = false;
	let stored: CaseViewMode | null = null;

	// ── Server data. A failed refresh keeps the last list that loaded. ──
	let lastLoaded = { issues: data.issues, storesTotal: data.storesTotal };
	$: if (!data.storesError) lastLoaded = { issues: data.issues, storesTotal: data.storesTotal };
	$: issues = data.storesError ? lastLoaded.issues : data.issues;
	$: storesTotal = data.storesError ? lastLoaded.storesTotal || data.storesTotal : data.storesTotal;

	// Saved views: kept from the last successful load; edits apply locally right away.
	let customViews: CaseView[] = data.views;
	$: if (!data.storesError) customViews = data.views;
	$: views = allViews(customViews);

	// ── URL state ──
	$: params = $page.url.searchParams;
	$: routeCaseId = $page.params.caseId ?? null;
	$: activeView = findView(views, resolveViewId(views, params));
	$: draft = normalizeDraft(activeView, parseDraft(params));
	$: filters = effectiveFilters(activeView, draft);
	$: urlView = parseViewMode(params.get('view'));
	$: view = resolveViewMode({ urlView, stored, hasCaseRoute: !!routeCaseId, viewLayout: activeView.layout });
	$: urlQuery = params.get('q') ?? '';
	$: assignee = params.get('as') ?? 'all';
	$: priorities = parsePriorities(params.get('priority'));
	$: myContactId = data.myContactId ?? null;
	// Without `view` in the URL the choice depends on localStorage: wait for the browser.
	$: ready = mounted || urlView !== null;

	// ── Search: filters as you type, written to the URL shortly after ──
	let query = $page.url.searchParams.get('q') ?? '';
	let seenUrlQuery = query;
	let committedQuery = query;
	let searchTimer: ReturnType<typeof setTimeout> | undefined;

	/** Take over a query that arrived from outside (Back/Forward, a link). */
	function adoptUrlQuery(next: string) {
		if (next === seenUrlQuery) return;
		seenUrlQuery = next;
		if (next === committedQuery) return; // our own write; the box may already be ahead
		clearTimeout(searchTimer);
		query = committedQuery = next;
	}
	$: adoptUrlQuery(urlQuery);

	function onSearch(value: string) {
		query = value;
		clearTimeout(searchTimer);
		searchTimer = setTimeout(commitQuery, 200);
	}
	function commitQuery() {
		// Build on a navigation in progress so typing doesn't cancel a selection.
		const target = new URL(get(navigating)?.to?.url ?? $page.url);
		if (target.pathname !== '/issues' && !target.pathname.startsWith('/issues/')) return;
		if (query) target.searchParams.set('q', query);
		else target.searchParams.delete('q');
		committedQuery = query;
		goto(`${target.pathname}${target.search}`, REPLACE);
	}

	// ── Descriptions and messages are searched on the server ──
	const textSearch = createCaseTextSearch();
	$: if (mounted) textSearch.run(query);
	onDestroy(textSearch.stop);
	$: matched = $textSearch.ids;

	// ── Derived list ──
	$: visible = filterByPriority(
		filterByAssignee(applyFilters(issues, filters, query, matched), assignee, myContactId),
		priorities
	);
	// The client's picklist; read-only users still get chips for the values on their cases.
	$: priorityChips = data.priorityOptions?.length
		? data.priorityOptions
		: [...new Set(issues.map((c) => c.Priority).filter((p): p is string => !!p))];
	$: inView = applyFilters(issues, filters, query, matched);
	$: priorityCounts = Object.fromEntries(priorityChips.map((p) => [p, filterByPriority(inView, [p]).length]));
	$: assigneePeople = assigneeOptions(issues);
	$: assigneeCounts = {
		me: filterByAssignee(issues, 'me', myContactId).length,
		others: filterByAssignee(issues, 'others', myContactId).length
	};
	// Worth showing once the team has more than one person (never for an assistant: they see only their own).
	$: showAssignee = !data.isAssistant && assigneePeople.length > 0;
	$: viewCounts = Object.fromEntries(views.map((v) => [v.id, countForFilters(issues, v)]));
	$: statusCounts = countByStatusGroup(filterByPriority(issues, priorities), filters, query, matched);
	$: serviceOptions = recordTypeOptions(issues, [...filters.recordTypes, ...views.flatMap((v) => v.recordTypes)]);
	// Only the statuses this view's groups can show (Open view: Draft … Waiting on Amazon).
	$: exactOptions = exactStatusOptions(availableStatuses(activeView), issues, filters.sfStatuses);
	$: pendingCaseId =
		$navigating?.to?.route.id === CASE_ROUTE ? ($navigating.to.params?.caseId ?? null) : null;
	$: activeCaseId = pendingCaseId ?? routeCaseId;
	$: rememberedCaseId = view === 'split' ? activeCaseId : params.get('case');
	$: detailLoading = !!pendingCaseId && pendingCaseId !== routeCaseId;
	$: splitHref = (caseId: string) =>
		caseListHref({ view: 'split', viewId: activeView.id, draft, query, caseId, assignee, priorities });

	/** Navigate in place, keeping view, unsaved filters, search and remembered case unless overridden. */
	function go(over: Partial<Parameters<typeof caseListHref>[0]> = {}) {
		clearTimeout(searchTimer);
		committedQuery = query;
		return goto(
			caseListHref({ view, viewId: activeView.id, draft, query, caseId: rememberedCaseId, assignee, priorities, ...over }),
			IN_PLACE
		);
	}
	function setView(next: CaseViewMode) {
		// A saved view's own layout is its default; only the standard views follow the remembered choice.
		if (activeView.layout === null) {
			writeStoredView(storage, next);
			stored = next;
		}
		go({ view: next });
	}
	function selectView(id: string) {
		checked = new Set();
		const target = findView(views, id);
		const next = resolveViewMode({ urlView: null, stored, viewLayout: target.layout });
		go({ view: next, viewId: target.id, draft: {} });
	}
	const withDraft = (change: CaseViewDraft) => go({ draft: normalizeDraft(activeView, { ...draft, ...change }) });
	const onToggleStatus = (g: StatusGroup) => withDraft({ statuses: toggleStatus(activeView, filters, g) });
	const onClearStatus = () => withDraft({ statuses: activeView.statuses });
	const onServices = (types: string[]) => withDraft({ recordTypes: types });
	const onAssignee = (value: string) => go({ assignee: value });
	const onTogglePriority = (p: string) =>
		go({ priorities: priorities.includes(p) ? priorities.filter((x) => x !== p) : [...priorities, p] });
	const onExactStatuses = (sfStatuses: string[]) => withDraft({ sfStatuses: normalizeExactStatuses(sfStatuses) });

	// ── Saved views: create / update / delete ──
	let builder: { editing: CaseView | null; initial: Partial<CaseViewInput> } | null = null;

	function openNewView() {
		builder = { editing: null, initial: {} };
	}
	function openEditView() {
		builder = { editing: activeView, initial: {} };
	}

	/** JSON request to the views API; resolves to the response body or an error message. */
	async function viewRequest(url: string, method: string, body?: unknown) {
		try {
			const res = await fetch(url, {
				method,
				headers: body ? { 'content-type': 'application/json' } : undefined,
				body: body ? JSON.stringify(body) : undefined
			});
			const json = await res.json().catch(() => ({}));
			if (!res.ok) return { error: String(json?.message ?? 'Could not save the view. Please try again.') };
			return { json };
		} catch {
			return { error: 'Could not reach the server. Check your connection and try again.' };
		}
	}
	const upsert = (saved: CaseView) =>
		(customViews = customViews.some((v) => v.id === saved.id)
			? customViews.map((v) => (v.id === saved.id ? saved : v))
			: [...customViews, saved]);

	async function saveBuilder(input: CaseViewInput): Promise<string | null> {
		const editing = builder?.editing ?? null;
		const r = editing
			? await viewRequest(`/api/cases/views/${editing.id}`, 'PATCH', input)
			: await viewRequest('/api/cases/views', 'POST', input);
		if (r.error || !r.json?.view) return r.error ?? 'Could not save the view.';
		const saved = r.json.view as CaseView;
		upsert(saved);
		builder = null;
		// Refresh after the navigation: an invalidate() started first would cancel it.
		await go({ view: saved.layout ?? view, viewId: saved.id, draft: {} });
		void invalidate(ISSUES_DEPENDENCY);
		return null;
	}
	async function deleteBuilderView(): Promise<string | null> {
		const editing = builder?.editing;
		if (!editing) return null;
		const r = await viewRequest(`/api/cases/views/${editing.id}`, 'DELETE');
		if (r.error) return r.error;
		customViews = customViews.filter((v) => v.id !== editing.id);
		builder = null;
		if (editing.id === activeView.id) await go({ viewId: 'open', draft: {}, view: resolveViewMode({ urlView: null, stored }) });
		void invalidate(ISSUES_DEPENDENCY);
		return null;
	}
	// ── Export: rows ticked in the table + the Export dialog ──
	let checked = new Set<string>();
	let exportOpen = false;
	let exportInitialFormat: ExportFormat = 'pdf';
	/** The dialog counts, and the server reads, the date ranges in this time zone. */
	let exportTimeZone = 'UTC';
	const FORMAT_KEY = 'cases:export-format:v1';

	/** Ticks follow the list: a case that leaves it is unticked. */
	function pruneChecked(rows: IssueRow[]) {
		if (checked.size === 0) return;
		const ids = new Set(rows.map((c) => c.Id));
		const next = new Set([...checked].filter((id) => ids.has(id)));
		if (next.size !== checked.size) checked = next;
	}
	$: pruneChecked(visible);
	$: checkedIds = visible.filter((c) => checked.has(c.Id)).map((c) => c.Id);

	function onCheck(id: string, on: boolean) {
		const next = new Set(checked);
		if (on) next.add(id);
		else next.delete(id);
		checked = next;
	}
	const onCheckAll = (on: boolean) => (checked = on ? new Set(visible.map((c) => c.Id)) : new Set());

	function openExport() {
		try {
			const f = storage().getItem(FORMAT_KEY);
			if (f === 'pdf' || f === 'csv' || f === 'xlsx') exportInitialFormat = f;
		} catch {
			/* ignore */
		}
		exportTimeZone = browserTimeZone();
		exportOpen = true;
	}
	async function runExport(choice: ExportChoice): Promise<string | null> {
		const ids = choice.selectedOnly ? checkedIds : undefined;
		const res = await downloadCaseExport({
			format: choice.format,
			list: exportListQuery($page.url.searchParams, { viewId: activeView.id, query }),
			columns: choice.columns,
			...(ids ? { ids } : {}),
			...(hasDateRanges(choice.dates) ? { dates: choice.dates } : {}),
			timeZone: exportTimeZone
		});
		if (!res.ok) return res.error;
		try {
			storage().setItem(FORMAT_KEY, choice.format);
		} catch {
			/* ignore */
		}
		const n = res.count ?? (ids ? ids.length : visible.length);
		announcement = `Exported ${n} case${n === 1 ? '' : 's'} as ${exportFormat(choice.format).label}.`;
		if (choice.saveColumns && activeView.editable) {
			// Every field of the view as it is, only the columns changed.
			const input = { ...activeView, scope: activeView.kind, layout: activeView.layout ?? view, columns: choice.columns };
			const r = await viewRequest(`/api/cases/views/${activeView.id}`, 'PATCH', input);
			if (r.error || !r.json?.view) return `The file was exported, but the columns were not saved. ${r.error ?? ''}`.trim();
			upsert(r.json.view as CaseView);
			void invalidate(ISSUES_DEPENDENCY);
		}
		exportOpen = false;
		return null;
	}

	$: toolbarProps = {
		views,
		activeView,
		viewCounts,
		filters,
		serviceOptions,
		exactStatusOptions: exactOptions,
		statusCounts,
		query,
		view,
		shownCount: visible.length,
		totalCount: issues.length,
		storesTotal,
		onSearch,
		onView: setView,
		onSelectView: selectView,
		onNewView: openNewView,
		onEditView: openEditView,
		onToggleStatus,
		onClearStatus,
		onServices,
		onExactStatuses,
		onExport: openExport,
		assignee,
		assigneePeople,
		assigneeCounts,
		showAssignee,
		onAssignee,
		priorityChips,
		priorityCounts,
		priorities,
		onTogglePriority
	};

	// ── Keep the URL explicit and consistent with the route ──
	$: if (mounted && !$navigating) normalizeUrl(urlView, routeCaseId);
	function normalizeUrl(explicit: CaseViewMode | null, caseId: string | null) {
		if (explicit && !(explicit === 'table' && caseId)) return;
		if (!explicit) stored = readStoredView(storage);
		const next = resolveViewMode({ urlView: explicit, stored, hasCaseRoute: !!caseId, viewLayout: activeView.layout });
		goto(
			caseListHref({ view: next, viewId: activeView.id, draft, query, caseId: caseId ?? params.get('case'), assignee, priorities }),
			REPLACE
		);
	}

	// ── Selection reconciliation + announcements ──
	let announcement = '';
	let previousIssues: IssueRow[] | null = null;
	let previousVisible: IssueRow[] = [];
	let reconcileQueued = false;

	function queueReconcile(..._changed: unknown[]) {
		if (!browser || reconcileQueued) return;
		reconcileQueued = true;
		queueMicrotask(reconcile);
	}
	function reconcile() {
		reconcileQueued = false;
		// Wait until the URL, the search box and the route agree with each other.
		if (!mounted || !urlView || get(navigating)?.to || query !== urlQuery || get(textSearch).pending) return;
		if (view === 'table' && routeCaseId) return;
		// Nothing has ever loaded: no basis for moving the selection.
		if (data.storesError && issues.length === 0) return;

		const refreshed = previousIssues !== null && previousIssues !== issues;
		const stillVisible = new Set(visible.map((c) => c.Id));
		const removed = refreshed
			? previousVisible.filter((c) => !stillVisible.has(c.Id)).map((c) => c.CaseNumber)
			: [];
		let nowSelected: string | null = null;
		let selectionCleared = false;

		if (view === 'split') {
			const next = reconcileSelection(
				previousVisible.map((c) => c.Id),
				visible.filter((c) => c.localStoreId).map((c) => c.Id),
				routeCaseId
			);
			if (routeCaseId && next !== routeCaseId) {
				goto(caseListHref({ view, viewId: activeView.id, draft, query, caseId: next, assignee, priorities }), REPLACE);
				nowSelected = visible.find((c) => c.Id === next)?.CaseNumber ?? null;
				selectionCleared = !next;
			} else if (!routeCaseId && next && !narrow) {
				// Narrow screens are list-first: nothing is opened until it's chosen.
				goto(splitHref(next), REPLACE);
			}
		}

		const message = describeListChange({ removed, nowSelected, selectionCleared });
		if (message) announcement = message;
		previousIssues = issues;
		previousVisible = visible;
	}
	$: queueReconcile(mounted, view, urlView, narrow, issues, visible, routeCaseId, urlQuery, $navigating);

	// ── Revalidation ──
	const refreshList = () => void refreshCaseData(ISSUES_DEPENDENCY);
	let stopPolling: (() => void) | null = null;
	function setPolling(on: boolean) {
		if (on) stopPolling ??= startVisiblePolling({ refresh: refreshList, doc: document });
		else {
			stopPolling?.();
			stopPolling = null;
		}
	}
	$: if (mounted) setPolling(view === 'split');

	onMount(() => {
		const media = window.matchMedia('(max-width: 900px)');
		const onMedia = () => (narrow = media.matches);
		onMedia();
		media.addEventListener('change', onMedia);
		const stopFocus = watchFocusRevalidation({ refresh: refreshList, win: window, doc: document });
		stored = readStoredView(storage);
		mounted = true;
		return () => {
			media.removeEventListener('change', onMedia);
			stopFocus();
			setPolling(false);
		};
	});
	onDestroy(() => clearTimeout(searchTimer));
</script>

<svelte:head><title>Cases — Appeals Doctor</title></svelte:head>

<Topbar
	title="Cases"
	subtitle="Cases across all your stores"
	crumbs={[{ label: 'Dashboard', href: '/dashboard' }, { label: 'Cases' }]}
/>

<div class="sr-only" role="status" aria-live="polite">{announcement}</div>

{#if !ready}
	<div class="content-area" aria-busy="true"></div>
{:else if view === 'table'}
	<div class="content-area">
		<CaseListToolbar {...toolbarProps} />
		<CaseListStatus
			storesError={data.storesError}
			{storesTotal}
			totalCount={issues.length}
			shownCount={visible.length}
			{query}
		/>
		{#if checkedIds.length > 0}
			<div class="selection-bar">
				<span><strong>{checkedIds.length}</strong> of {visible.length} selected</span>
				<button type="button" class="btn btn-primary btn-sm" on:click={openExport}>Export selected</button>
				<button type="button" class="link" on:click={() => (checked = new Set())}>Clear selection</button>
			</div>
		{/if}
		{#if visible.length > 0}
			<CaseTable
				cases={visible}
				columns={activeView.columns}
				showAssignee={assigneePeople.length > 0}
				selectedId={params.get('case')}
				{checked}
				{onCheck}
				{onCheckAll}
				priorityOptions={data.priorityOptions}
				onPriorityChanged={refreshAfterCaseMutation}
			/>
		{/if}
	</div>
{:else}
	<CaseSplitShell hasSelection={!!activeCaseId} loading={detailLoading} selectionKey={routeCaseId}>
		<CaseListToolbar slot="toolbar" {...toolbarProps} />
		<svelte:fragment slot="list">
			<div class="list-status">
				<CaseListStatus
					storesError={data.storesError}
					{storesTotal}
					totalCount={issues.length}
					shownCount={visible.length}
					{query}
				/>
			</div>
			{#if visible.length > 0}
				<CaseCompactList
					cases={visible}
					selectedId={activeCaseId}
					hrefFor={splitHref}
					priorityOptions={data.priorityOptions}
					onPriorityChanged={refreshAfterCaseMutation}
				/>
			{/if}
		</svelte:fragment>
		<slot />
	</CaseSplitShell>
{/if}

{#if builder}
	<CaseViewBuilder
		editing={builder.editing}
		initial={builder.initial}
		{serviceOptions}
		exactStatusOptionsFor={(groups: StatusGroup[], selected: string[]) => exactStatusOptions(groups, issues, selected)}
		countFor={(f: CaseViewFilters) => countForFilters(issues, f)}
		onSave={saveBuilder}
		onDelete={builder.editing ? deleteBuilderView : null}
		onClose={() => (builder = null)}
	/>
{/if}

{#if exportOpen}
	<CaseExportDialog
		view={activeView}
		cases={visible}
		{checkedIds}
		timeZone={exportTimeZone}
		canCheck={view === 'table'}
		initialFormat={exportInitialFormat}
		onExport={runExport}
		onClose={() => (exportOpen = false)}
	/>
{/if}

<style>
	.content-area { flex: 1; overflow-y: auto; padding: 22px 26px; }
	.list-status:not(:empty) { padding: 12px 16px 0; }
	.selection-bar {
		display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 10px;
		padding: 8px 12px; border: 1px solid #c9d2e1; border-radius: var(--radius); background: #f3f6fc;
		font-size: 13px; color: var(--navy);
	}
	.selection-bar .link {
		border: none; background: transparent; color: var(--navy); font-size: 12px; font-weight: 600;
		text-decoration: underline; cursor: pointer; padding: 4px 6px;
	}
	.sr-only {
		position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
		overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
	}
</style>
