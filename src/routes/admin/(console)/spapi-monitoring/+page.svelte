<script lang="ts">
	import { useAdminTime } from '$lib/admin/tz';
	import type { PageData } from './$types';
	export let data: PageData;
	const { fmt } = useAdminTime();

	$: when = (v: Date | string | null | undefined) => (v ? $fmt(v) : '—');
	$: m = data.m;
	$: s = data.switches;
	const hours = (h: number | null | undefined) => (h === null || h === undefined ? '—' : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`);
	const ago = (d: Date | string | null | undefined) => {
		if (!d) return 'never';
		const min = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 60000));
		return min < 90 ? `${min} min ago` : min < 2880 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
	};
	const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : '0%');
	const JOB_LABEL: Record<string, string> = { 'spapi-issue-scan': 'Issue scan (hourly)', 'spapi-connection-check': 'Connection check (daily)', 'spn-drain': 'Notifications (every few minutes)' };
	const STAT_LABEL: Record<string, string> = {
		stores_scanned: 'Stores scanned', enrichments_collected: 'Issues given extra Amazon detail', enrichment_errors: 'Extra-detail failures', enrichment_skipped_time: 'Extra detail skipped (out of time)',
		case_status_read: 'Case statuses read', case_status_changed: 'Case status changes', case_status_errors: 'Case status read failures',
		case_refresh_updated: 'Cases updated in Salesforce', case_refresh_error: 'Case update failures', cases_created: 'Cases created by the scan', cases_would_create: 'Cases the scan would create (not enabled)',
		store_errors: 'Store scan failures', finance_errors: 'Claims lookup failures', case_errors: 'Case creation failures', comments_added: 'Comments added to Cases'
	};
	const EVENT_LABEL: Record<string, string> = {
		detected: 'Detected', updated: 'Updated', severity_changed: 'Severity changed', escalated: 'Escalated', evidence_added: 'New evidence', resolved: 'Resolved', reopened: 'Reopened',
		suppressed: 'Suppressed', synced_to_sf: 'Synced to Salesforce', sf_update_sent: 'Salesforce updated', sf_error: 'Salesforce error', enriched: 'Extra detail collected', note: 'Notes (Case status etc.)'
	};
	$: maxCalls = m ? Math.max(1, ...m.usage.byHour.map((h) => h.calls)) : 1;
	$: problems = m ? [
		...m.jobs.filter((j) => j.state === 'late').map((j) => `${JOB_LABEL[j.job] ?? j.job} has not succeeded recently (last success ${ago(j.lastSuccessAt)}).`),
		...(m.stores.lost ? [`${m.stores.lost} store(s) lost their Amazon connection.`] : []),
		...(m.usage.auth24h ? [`Amazon denied ${m.usage.auth24h} call(s) in 24 h (a role may be missing).`] : []),
		...(m.handling.closedButActive ? [`${m.handling.closedButActive} Case(s) closed while Amazon still reports the issue.`] : []),
		...(m.handling.syncFailures ? [`${m.handling.syncFailures} issue(s) failed to create a Case.`] : []),
		...(m.spn.oldestUnprocessedMinutes !== null && m.spn.oldestUnprocessedMinutes > 30 ? [`Notifications have waited ${Math.round(m.spn.oldestUnprocessedMinutes)} min unprocessed.`] : [])
	] : [];
</script>

<svelte:head><title>SP-API Monitoring — Admin</title></svelte:head>
<h1 class="adm-h1">SP-API Monitoring</h1>
<p class="adm-sub">
	Whether the Amazon monitor is running, how many Amazon calls it makes, what fails, and how issues are being handled. Admin only; nothing here is visible to customers.
	Watching <strong>{data.focus.join(', ')}</strong>. <a href="/admin/spapi-issues">Open the issues list →</a>
</p>

{#if !s.enabled}<div class="adm-banner"><strong>Monitoring is off.</strong> Scheduled scans are not running (<span class="adm-mono">SPAPI_MONITOR_ENABLED</span>).</div>{/if}
{#if s.problems.length}<div class="adm-banner"><strong>Configuration:</strong> {s.problems.join(' ')}</div>{/if}

{#if !data.ready}
	<div class="adm-card"><p class="adm-null">Monitoring history is not set up in this database yet. Apply migrations <span class="adm-mono">054</span> to <span class="adm-mono">057</span>, then reload.</p></div>
{:else if m}
	<div class="adm-card status" class:bad={problems.length}>
		{#if problems.length === 0}<strong style="color:#15803d">Everything looks normal.</strong> Jobs are on time and nothing needs attention.{:else}
			<strong style="color:#b91c1c">{problems.length} thing{problems.length === 1 ? '' : 's'} need attention</strong>
			<ul class="plain">{#each problems as p}<li>{p}</li>{/each}</ul>
		{/if}
	</div>

	<div class="tiles">
		<div class="tile"><span class="n">{m.jobs.filter((j) => j.state === 'ok').length}/{m.jobs.length}</span><span class="l">Jobs on time</span><span class="h">failed runs, 24 h: {m.jobs.reduce((a, j) => a + j.failed24h, 0)}</span></div>
		<div class="tile"><span class="n">{m.usage.totalCalls24h}</span><span class="l">Amazon calls, 24 h</span><span class="h">7 days: {m.usage.calls7d} · failed {pct(m.usage.errors24h, m.usage.totalCalls24h)}</span></div>
		<div class="tile"><span class="n" style={m.usage.throttled24h ? 'color:#c2410c' : ''}>{m.usage.throttled24h}</span><span class="l">Throttled (429)</span><span class="h">Amazon asked us to slow down</span></div>
		<div class="tile"><span class="n" style={m.errors.count24h ? 'color:#b91c1c' : ''}>{m.errors.count24h}</span><span class="l">Errors logged, 24 h</span><span class="h">7 days: {m.errors.count7d}</span></div>
		<div class="tile"><span class="n">{m.stores.healthy}/{m.stores.total}</span><span class="l">Stores healthy</span><span class="h">degraded {m.stores.degraded} · lost {m.stores.lost} · unknown {m.stores.unknown}</span></div>
		<div class="tile"><span class="n">{m.spn.received24h}</span><span class="l">Notifications, 24 h</span><span class="h">waiting {m.spn.unprocessed} · unmatched {m.spn.unmatched}</span></div>
	</div>

	<div class="adm-card">
		<h2>Scheduled jobs</h2>
		<div class="adm-tablewrap"><table class="adm-table">
			<thead><tr><th>Job</th><th>State</th><th>Last run</th><th>Last success</th><th>Runs, 24 h</th><th>Failed</th><th>Skipped</th><th>Average time</th></tr></thead>
			<tbody>{#each m.jobs as j}
				<tr>
					<td>{JOB_LABEL[j.job] ?? j.job}</td>
					<td><span class="pill" style={j.state === 'ok' ? 'background:#DCFCE7;color:#15803d' : j.state === 'late' ? 'background:#FEE2E2;color:#b91c1c' : 'background:#F1F5F9;color:#475569'}>{j.state === 'ok' ? 'on time' : j.state === 'late' ? 'late' : 'no runs'}</span></td>
					<td class="small">{ago(j.lastRunAt)}{#if j.lastStatus} · {j.lastStatus}{/if}{#if j.lastError}<div class="err">{j.lastError}</div>{/if}</td>
					<td class="small">{ago(j.lastSuccessAt)}</td>
					<td>{j.runs24h}</td><td style={j.failed24h ? 'color:#b91c1c;font-weight:700' : ''}>{j.failed24h}</td><td>{j.skipped24h}</td>
					<td>{j.avgSeconds24h === null ? '—' : `${j.avgSeconds24h.toFixed(1)} s`}</td>
				</tr>
			{/each}</tbody>
		</table></div>
		<p class="small adm-muted">"Late" means no successful run within three expected intervals. Skipped runs are normal when another run holds the lease or monitoring is off.</p>
	</div>

	<div class="adm-card">
		<h2>Amazon calls, last 24 hours</h2>
		{#if m.usage.byOperation.length === 0}<p class="adm-null">No calls recorded yet. Counting starts after migration 057 is applied and a run finishes.</p>{:else}
			<div class="bars" title="Calls per hour">{#each m.usage.byHour as h}<div class="bar" style={`height:${Math.max(3, (h.calls / maxCalls) * 100)}%`} class:e={h.errors > 0} title={`${when(h.hour)}: ${h.calls} calls, ${h.errors} not OK`}></div>{/each}</div>
			<div class="adm-tablewrap"><table class="adm-table">
				<thead><tr><th>Amazon operation</th><th>Calls</th><th>Not OK</th><th>Throttled</th><th>Denied</th><th>Average</th><th>Slowest</th></tr></thead>
				<tbody>{#each m.usage.byOperation as u}
					<tr><td class="adm-mono small">{u.operation}</td><td>{u.calls}</td><td style={u.errors ? 'color:#b91c1c' : ''}>{u.errors} <span class="adm-muted small">({pct(u.errors, u.calls)})</span></td>
						<td>{u.throttled}</td><td style={u.auth ? 'color:#b91c1c;font-weight:700' : ''}>{u.auth}</td><td>{u.avgMs === null ? '—' : `${Math.round(u.avgMs)} ms`}</td><td>{u.maxMs} ms</td></tr>
				{/each}</tbody>
			</table></div>
			<p class="small adm-muted">"Denied" is HTTP 401 or 403: usually a missing app role or a seller who must authorize again. Retries count as separate calls. Extra-detail lookups {data.enrichment ? 'are on' : 'are off'} (<span class="adm-mono">SPAPI_MONITOR_ENRICH</span>).</p>
		{/if}
	</div>

	<div class="grid2">
		<div class="adm-card">
			<h2>What the runs did, 24 hours</h2>
			{#if Object.keys(m.runStats24h).length === 0}<p class="adm-null">Nothing recorded.</p>{:else}
				<dl class="adm-kv">{#each Object.entries(m.runStats24h) as [k, v]}<dt>{STAT_LABEL[k] ?? k}</dt><dd style={/error|failure/i.test(STAT_LABEL[k] ?? k) && v ? 'color:#b91c1c' : ''}>{v}</dd>{/each}</dl>
			{/if}
		</div>
		<div class="adm-card">
			<h2>How issues are being handled</h2>
			<dl class="adm-kv">
				<dt>Waiting for an admin</dt><dd>{m.handling.waiting} <span class="adm-muted small">(oldest {hours(m.handling.oldestWaitingHours)})</span></dd>
				<dt>With a Salesforce Case</dt><dd>{m.handling.withCase} <span class="adm-muted small">(open {m.handling.caseOpen} · closed {m.handling.caseClosed})</span></dd>
				<dt>Closed, still reported</dt><dd style={m.handling.closedButActive ? 'color:#b91c1c;font-weight:700' : ''}>{#if m.handling.closedButActive}<a href="/admin/spapi-issues?synced=closed">{m.handling.closedButActive}</a>{:else}0{/if}</dd>
				<dt>Case creation failures</dt><dd style={m.handling.syncFailures ? 'color:#b91c1c' : ''}>{m.handling.syncFailures}</dd>
				<dt>Average time to a Case</dt><dd>{hours(m.handling.avgHoursToCase)} <span class="adm-muted small">(90 days)</span></dd>
				<dt>Average time a Case stays open</dt><dd>{hours(m.handling.avgHoursCaseOpen)} <span class="adm-muted small">(closed, 90 days)</span></dd>
				<dt>Resolved by Amazon, 7 days</dt><dd>{m.handling.resolved7d}</dd>
				<dt>Salesforce, 24 h</dt><dd>{m.handling.salesforce24h.updates} sent · <span style={m.handling.salesforce24h.errors ? 'color:#b91c1c' : ''}>{m.handling.salesforce24h.errors} errors</span></dd>
				<dt>Case status read-back</dt><dd>{data.caseStatusRead ? 'on' : 'off'}</dd>
			</dl>
			{#if m.handling.adminActions30d.length}
				<h3>Admin actions, 30 days</h3>
				<ul class="plain">{#each m.handling.adminActions30d as a}<li>{a.actor.replace(/^admin:/, '')} <span class="adm-muted">· {a.n}</span></li>{/each}</ul>
			{/if}
		</div>
	</div>

	<div class="adm-card">
		<h2>Issue activity, 24 hours</h2>
		{#if m.handling.events24h.length === 0}<p class="adm-null">No issue changes.</p>{:else}
			<div class="chips">{#each m.handling.events24h as e}<span class="chip">{EVENT_LABEL[e.event_type] ?? e.event_type}: <strong>{e.n}</strong></span>{/each}</div>
		{/if}
	</div>

	<div class="adm-card">
		<h2>Stores needing attention</h2>
		{#if m.stores.problems.length === 0 && m.stores.staleScan.length === 0}<p class="adm-null">None. Every connected store is healthy and was scanned recently.</p>{:else}
			{#if m.stores.problems.length}
				<h3>Connection problems</h3>
				<div class="adm-tablewrap"><table class="adm-table"><thead><tr><th>Store</th><th>State</th><th>Reason</th><th>Last healthy</th></tr></thead>
					<tbody>{#each m.stores.problems as p}<tr><td><a href={`/admin/spapi-issues?store=${p.store_id}`}>{p.name}</a></td><td>{p.health}</td><td class="small">{p.code ?? ''} {p.error ?? ''}</td><td class="small">{when(p.since)}</td></tr>{/each}</tbody></table></div>
			{/if}
			{#if m.stores.staleScan.length}
				<h3>Not scanned for over 6 hours</h3>
				<ul class="plain">{#each m.stores.staleScan as st}<li><a href={`/admin/spapi-issues?store=${st.store_id}`}>{st.name}</a> <span class="adm-muted">· last scan {ago(st.last_scan_at)}</span></li>{/each}</ul>
			{/if}
		{/if}
	</div>

	<div class="adm-card">
		<h2>Errors</h2>
		{#if m.errors.bySource.length === 0}<p class="adm-null">No monitor errors in the last 24 hours.</p>{:else}
			<h3>Last 24 hours, by source</h3>
			<ul class="plain">{#each m.errors.bySource as e}<li><span class="adm-mono small">{e.source}</span> · {e.operation} <span class="adm-muted">· {e.n}× · last {ago(e.last)}</span></li>{/each}</ul>
		{/if}
		{#if m.errors.recent.length}
			<h3>Latest</h3>
			<div class="adm-tablewrap"><table class="adm-table"><thead><tr><th>When</th><th>Where</th><th>Message</th></tr></thead>
				<tbody>{#each m.errors.recent as e}<tr><td class="small">{when(e.at)}</td><td class="small adm-mono">{e.source.replace('amazon_monitor.', '')} · {e.operation}</td><td class="small">{e.message}</td></tr>{/each}</tbody></table></div>
		{/if}
	</div>
{/if}

<style>
	.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 16px; }
	.tile { background: #fff; border: 1px solid var(--grey-line); border-radius: 12px; padding: 12px 16px; display: flex; flex-direction: column; gap: 2px; box-shadow: var(--shadow); }
	.tile .n { font-size: 26px; font-weight: 800; }
	.tile .l { font-size: 13px; font-weight: 700; }
	.tile .h { font-size: 12px; color: var(--grey-text); }
	.status { border-left: 4px solid #15803d; }
	.status.bad { border-left-color: #b91c1c; }
	.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
	h3 { font-size: 13px; margin: 12px 0 8px; }
	.plain { margin: 6px 0 0; padding-left: 18px; font-size: 13px; }
	.pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
	.small { font-size: 12px; }
	.err { color: #b91c1c; }
	.bars { display: flex; align-items: flex-end; gap: 3px; height: 70px; margin-bottom: 12px; }
	.bar { flex: 1; background: #93c5fd; border-radius: 2px 2px 0 0; min-height: 3px; }
	.bar.e { background: #fca5a5; }
	.chips { display: flex; flex-wrap: wrap; gap: 8px; }
	.chip { background: #F1F5F9; border-radius: 999px; padding: 4px 12px; font-size: 12px; }
</style>
