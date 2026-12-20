<script lang="ts">
	import { useAdminTime } from '$lib/admin/tz';
	import type { PageData } from './$types';
	export let data: PageData;
	const { fmt } = useAdminTime();

	$: when = (v: Date | string | null | undefined) => (v ? $fmt(v) : '—');
	$: o = data.overview;
	$: f = data.filters;
	$: s = data.switches;

	const TONE: Record<string, [string, string]> = {
		critical: ['#FEE2E2', '#b91c1c'], high: ['#FFEDD5', '#c2410c'], medium: ['#FEF3C7', '#92400e'], low: ['#E0F2FE', '#075985']
	};
	const tone = (sev: string) => TONE[sev] ?? ['#F1F5F9', '#475569'];
	const STATUS_HELP: Record<string, string> = {
		open: 'Clear signal; waiting for an admin.',
		review: 'Needs a person to judge.',
		case_created: 'Has a Salesforce Case.',
		linked_existing: 'Linked to a Case that already existed.',
		suppressed: 'Ignored on purpose.',
		resolved: 'Amazon no longer reports it.'
	};
	const hours = (h: number | null | undefined) => (h === null || h === undefined ? '—' : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`);
	$: query = (over: Record<string, string | null>) => {
		const p = new URLSearchParams();
		const cur: Record<string, string | null> = { status: f.status, severity: f.severity, type: f.type, store: f.storeId, synced: f.synced, page: null };
		for (const [k, v] of Object.entries({ ...cur, ...over })) if (v) p.set(k, v);
		const q = p.toString();
		return q ? `?${q}` : '';
	};
</script>

<svelte:head><title>SP-API Issues — Admin</title></svelte:head>
<h1 class="adm-h1">SP-API Issues</h1>
<p class="adm-sub">
	Issues found from Amazon for connected stores, with the reason each was raised and its full history. Admin only: nothing on this page is visible to customers.
	<a href="/admin/spapi-monitoring">Monitoring and usage →</a> ·
	Watching marketplace{data.focus.length === 1 ? '' : 's'}: <strong>{data.focus.join(', ')}</strong>.
</p>

{#if !s.enabled}<div class="adm-banner"><strong>Monitoring is off.</strong> Scheduled scans are not running (<span class="adm-mono">SPAPI_MONITOR_ENABLED</span>). Only manual checks add issues.</div>{/if}
{#if s.problems.length}<div class="adm-banner"><strong>Configuration:</strong> {s.problems.join(' ')}</div>{/if}

{#if !data.ready}
	<div class="adm-card"><p class="adm-null">Issue history is not set up in this database yet. Apply <span class="adm-mono">db/migrations/054_spapi_issue_events.sql</span>, then reload.</p></div>
{:else if o}
	<div class="tiles">
		<div class="tile"><span class="n">{o.waiting}</span><span class="l">Waiting for an admin</span><span class="h">oldest: {hours(o.oldestWaitingHours)}</span></div>
		<div class="tile"><span class="n" style="color:#b91c1c">{o.bySeverity.critical ?? 0}</span><span class="l">Critical, active</span><span class="h">high: {o.bySeverity.high ?? 0} · medium: {o.bySeverity.medium ?? 0} · low: {o.bySeverity.low ?? 0}</span></div>
		<div class="tile"><span class="n">{o.synced}</span><span class="l">With a Salesforce Case</span><span class="h">updated in last 24 h: {o.syncedUpdatedLast24h}{#if o.closedButActive} · <a href={`/admin/spapi-issues${query({ synced: 'closed' })}`} style="color:#b91c1c">{o.closedButActive} closed, still reported</a>{/if}</span></div>
		<div class="tile"><span class="n" style={o.syncFailures ? 'color:#b91c1c' : ''}>{o.syncFailures}</span><span class="l">Sync failures</span><span class="h">issues with an error to retry</span></div>
		<div class="tile"><span class="n">{o.resolved7d}</span><span class="l">Resolved, 7 days</span><span class="h">30 days: {o.resolved30d}</span></div>
		<div class="tile"><span class="n">{o.stores.connected}</span><span class="l">Stores monitored</span><span class="h">healthy {o.stores.healthy} · degraded {o.stores.degraded} · lost {o.stores.lost}</span></div>
	</div>

	<div class="adm-card">
		<h2>How issues are being handled</h2>
		<div class="grid3">
			<div>
				<h3>Waiting, by age</h3>
				<dl class="adm-kv">
					<dt>Under 1 day</dt><dd>{o.ageBuckets.under1d}</dd>
					<dt>1 to 3 days</dt><dd>{o.ageBuckets.d1to3}</dd>
					<dt>Over 3 days</dt><dd><strong style={o.ageBuckets.over3d ? 'color:#b91c1c' : ''}>{o.ageBuckets.over3d}</strong></dd>
					<dt>Average time to Case</dt><dd>{hours(o.avgHoursToSync)} <span class="adm-muted small">(last 90 days)</span></dd>
				</dl>
			</div>
			<div>
				<h3>Salesforce Cases, by status</h3>
				{#if o.caseStatuses.length === 0}<p class="adm-null">No Cases yet.</p>{:else}
					<dl class="adm-kv">{#each o.caseStatuses as c}<dt>{c.status}</dt><dd>{c.n}</dd>{/each}</dl>
				{/if}
			</div>
			<div>
				<h3>Most common, active</h3>
				{#if o.topTypes.length === 0}<p class="adm-null">None.</p>{:else}
					<ol class="plain">{#each o.topTypes as t}<li><a href={`/admin/spapi-issues${query({ type: t.issue_type })}`}>{t.label}</a> <span class="adm-muted">· {t.n}</span></li>{/each}</ol>
				{/if}
			</div>
			<div>
				<h3>Stores with most issues</h3>
				{#if o.topStores.length === 0}<p class="adm-null">None.</p>{:else}
					<ol class="plain">{#each o.topStores as t}<li><a href={`/admin/spapi-issues${query({ store: t.store_id })}`}>{t.name}</a> <span class="adm-muted">· {t.n}</span></li>{/each}</ol>
				{/if}
			</div>
		</div>
		{#if o.adminActions30d.length}
			<p class="small adm-muted">Admin actions in the last 30 days: {o.adminActions30d.map((a) => `${a.actor.replace('admin:', '')} ${a.n}`).join(' · ')}</p>
		{/if}
	</div>

	<div class="adm-card">
		<h2>Issues</h2>
		<form method="GET" class="adm-row">
			<label>Status
				<select name="status" value={f.status ?? ''}>
					<option value="">Active (not resolved)</option>
					{#each data.options.statuses as v}<option value={v} selected={f.status === v}>{v.replace('_', ' ')}</option>{/each}
				</select>
			</label>
			<label>Severity
				<select name="severity"><option value="">Any</option>{#each data.options.severities as v}<option value={v} selected={f.severity === v}>{v}</option>{/each}</select>
			</label>
			<label>Type
				<select name="type"><option value="">Any</option>{#each data.options.types as t}<option value={t.key} selected={f.type === t.key}>{t.label}</option>{/each}</select>
			</label>
			<label>Salesforce
				<select name="synced"><option value="">Any</option><option value="yes" selected={f.synced === 'yes'}>Has a Case</option><option value="no" selected={f.synced === 'no'}>Not synced</option><option value="closed" selected={f.synced === 'closed'}>Case closed, issue still reported</option></select>
			</label>
			{#if f.storeId}<input type="hidden" name="store" value={f.storeId} />{/if}
			<button class="adm-btn" type="submit">Filter</button>
			{#if f.status || f.severity || f.type || f.storeId || f.synced}<a class="adm-btn secondary" href="/admin/spapi-issues">Clear</a>{/if}
		</form>
		{#if f.storeId}<p class="small adm-muted">Showing one store only. <a href={`/admin/spapi-issues${query({ store: null })}`}>Show all stores</a></p>{/if}

		{#if data.rows.length === 0}<p class="adm-null">No issues match. {f.status || f.severity || f.type || f.storeId || f.synced ? '' : 'Nothing is open right now.'}</p>{:else}
			<div class="adm-table-wrap"><table class="adm-table">
				<thead><tr><th scope="col">Issue</th><th scope="col">Store</th><th scope="col">Severity</th><th scope="col">Status</th><th scope="col">Salesforce</th><th scope="col">Seen</th><th scope="col">First / last</th></tr></thead>
				<tbody>{#each data.rows as r}
					<tr>
						<td><a href={`/admin/spapi-issues/${r.id}`}><strong>{r.title}</strong></a><div class="adm-muted small">{r.type_label} · {r.confidence} confidence</div></td>
						<td><a href={`/admin/accounts/${r.account_id}/spapi?store=${r.store_id}`}>{r.store_name}</a></td>
						<td><span class="pill" style="background:{tone(r.severity)[0]};color:{tone(r.severity)[1]}">{r.severity}</span></td>
						<td title={STATUS_HELP[r.status] ?? ''}>{r.status.replace('_', ' ')}{#if r.resolved_at}<div class="adm-muted small">{when(r.resolved_at)}</div>{/if}</td>
						<td>{#if r.sfdc_case_id}<span class="adm-mono small">{r.sfdc_case_id}</span>{#if r.sf_case_status}<div class="small" style={r.sf_case_closed && r.status !== 'resolved' ? 'color:#b91c1c' : ''}>{r.sf_case_status}{r.sf_case_closed ? ' (closed)' : ''}</div>{/if}{:else}<span class="adm-muted">not synced</span>{/if}{#if r.last_case_error}<div class="small err">error: {r.last_case_error}</div>{/if}</td>
						<td>{r.occurrences}×</td>
						<td class="small">{when(r.first_seen_at)}<br />{when(r.last_seen_at)}</td>
					</tr>
				{/each}</tbody>
			</table></div>
			<p class="small">
				{#if f.page > 1}<a href={`/admin/spapi-issues${query({ page: String(f.page - 1) })}`}>← Newer</a>{/if}
				<span class="adm-muted">Page {f.page}</span>
				{#if data.hasMore}<a href={`/admin/spapi-issues${query({ page: String(f.page + 1) })}`}>Older →</a>{/if}
			</p>
		{/if}
	</div>
{/if}

<style>
	.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 16px; }
	.tile { background: #fff; border: 1px solid var(--grey-line); border-radius: 12px; padding: 12px 16px; display: flex; flex-direction: column; gap: 2px; box-shadow: var(--shadow); }
	.tile .n { font-size: 26px; font-weight: 800; }
	.tile .l { font-size: 13px; font-weight: 700; }
	.tile .h { font-size: 12px; color: var(--grey-text); }
	.grid3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
	h3 { font-size: 13px; margin: 0 0 8px; }
	.plain { margin: 0; padding-left: 18px; font-size: 13px; }
	.pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
	.small { font-size: 12px; }
	.err { color: #b91c1c; }
	.secondary { background: #fff; border: 1.5px solid var(--grey-line); }
</style>
