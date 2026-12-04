<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/stores';
	import { useAdminTime } from '$lib/admin/tz';
	import RunTrace from './RunTrace.svelte';
	import type { ActionData, PageData } from './$types';
	export let data: PageData;
	export let form: ActionData;
	const { fmt } = useAdminTime();
	let busy = false;

	$: when = (v: Date | string | null | undefined) => (v ? $fmt(v) : '—');
	$: base = `/admin/accounts/${$page.params.accountId}/spapi`;
	$: s = data.switches;
	$: store = data.stores.find((x) => x.id === data.selectedId) ?? null;
	$: detail = data.detail;
	$: latestRun = detail?.runs[0] ?? null;
	$: problem = form && 'error' in form ? String(form.error) : null;

	type Rate = { rate: number | null; status: string | null } | null | undefined;
	type Marketplace = {
		marketplaceId: string; accountStatus: string | null; ahrScore: number | null; ahrStatus: string | null;
		odr: ({ channel: string } & NonNullable<Rate>)[]; lsr: Rate; pfcr: Rate; vtr: Rate; otdr: Rate;
		policy: Record<string, { count: number | null }>;
	};
	$: performance = (detail?.snapshots.find((x) => x.kind === 'performance')?.data ?? null) as { marketplaces: Marketplace[] } | null;
	const pct = (r: Rate) => (r && r.rate !== null ? `${(r.rate * 100).toFixed(2)}%${r.status ? ` · ${r.status}` : ''}` : '—');
	const violations = (m: Marketplace) => Object.entries(m.policy).filter(([, v]) => (v.count ?? 0) > 0).map(([k, v]) => `${k}: ${v.count}`).join(', ') || 'none';

	const SNAPSHOT: Record<string, string> = {
		performance: 'Account Health report', listing_issues: 'Listings with errors', participations: 'Marketplaces', finances: 'Claims and chargebacks'
	};
	const TONE: Record<string, [string, string]> = {
		healthy: ['#DCFCE7', '#15803d'], NORMAL: ['#DCFCE7', '#15803d'], active: ['#DCFCE7', '#15803d'],
		degraded: ['#FEF3C7', '#92400e'], AT_RISK: ['#FEF3C7', '#92400e'], partial: ['#FEF3C7', '#92400e'], high: ['#FEF3C7', '#92400e'],
		lost: ['#FEE2E2', '#b91c1c'], DEACTIVATED: ['#FEE2E2', '#b91c1c'], missing: ['#FEE2E2', '#b91c1c'], error: ['#FEE2E2', '#b91c1c'], critical: ['#FEE2E2', '#b91c1c']
	};
	const tone = (v: string | null | undefined) => TONE[v ?? ''] ?? ['#EEF2F7', '#475569'];
</script>

<svelte:head><title>SP-API Monitoring — Admin</title></svelte:head>

<div class="adm-card">
	<h2>SP-API monitoring</h2>
	{#if s.customersAffected}
		<div class="adm-alert warn"><strong>Customer-facing mode is ON.</strong> The scheduled monitor may change store status{s.salesforceWrites ? ', sync to Salesforce' : ''}{s.caseCreation ? ' and open Cases the customer can see' : ''}.</div>
	{:else}
		<div class="adm-alert info"><strong>Admin only.</strong> The monitor records what it sees in its own tables. Customers see nothing: no store status changes, no Salesforce records, no Cases, no messages.</div>
	{/if}
	<dl class="adm-kv">
		<dt>Scheduled monitoring</dt><dd>{s.enabled ? 'On' : 'Off — data is collected only when someone clicks “Run check now”'}</dd>
		<dt>Dry run</dt><dd>{s.dryRun ? 'On' : 'Off'}</dd>
		<dt>Customer-facing changes</dt><dd>{s.customersAffected ? 'Allowed' : 'Blocked'}</dd>
		<dt>Salesforce sync / new Cases</dt><dd>{s.salesforceWrites ? 'On' : 'Off'} / {s.caseCreation ? 'On' : 'Off'}</dd>
		<dt>Amazon notifications (SPN)</dt><dd>{s.notifications ? 'On' : 'Off — changes are found by checks only'}</dd>
		<dt>Store allowlist</dt><dd>{s.allowlisted === null ? 'All connected stores' : `${s.allowlisted} store(s) for scheduled runs`}</dd>
		<dt>History kept</dt><dd>Snapshots and notifications {s.retentionDays} days (latest two snapshots of each kind always kept)</dd>
	</dl>
	{#if s.enabled}{#each s.problems as p}<div class="adm-alert warn">{p}</div>{/each}{/if}
</div>

{#if !data.ready}
	<div class="adm-card"><div class="adm-alert warn">The monitoring tables do not exist in this database yet. Apply <span class="adm-mono">db/migrations/049_amazon_monitor.sql</span>, then reload.</div></div>
{:else}
	<div class="adm-card">
		<h2>Stores</h2>
		{#if data.stores.length === 0}<p class="adm-null">This account has no stores.</p>{:else}
			<div class="adm-table-wrap"><table class="adm-table">
				<thead><tr><th scope="col">Store</th><th scope="col">SP-API health</th><th scope="col">Account status</th><th scope="col">Health rating</th><th scope="col">Notifications</th><th scope="col">Active findings</th><th scope="col">Last check</th><th scope="col">Last scan</th></tr></thead>
				<tbody>{#each data.stores as x}
					<tr class:selected={x.id === data.selectedId}>
						<td><a href="{base}?store={x.id}" aria-current={x.id === data.selectedId ? 'true' : undefined}>{x.name}</a>{#if !x.checkable}<div class="adm-muted small">Amazon not connected</div>{/if}</td>
						<td><span class="pill" style="background:{tone(x.spapi_health)[0]};color:{tone(x.spapi_health)[1]}">{x.spapi_health ?? 'never checked'}</span></td>
						<td><span class="pill" style="background:{tone(x.account_status)[0]};color:{tone(x.account_status)[1]}">{x.account_status ?? 'unknown'}</span></td>
						<td>{x.ahr_score ?? '—'}{x.ahr_status ? ` · ${x.ahr_status}` : ''}</td>
						<td>{x.spn_health ?? '—'}</td>
						<td>{x.active_findings}</td>
						<td>{when(x.spapi_checked_at)}</td>
						<td>{when(x.last_scan_at)}</td>
					</tr>
				{/each}</tbody>
			</table></div>
		{/if}
	</div>

	{#if store && detail}
		<div class="adm-card">
			<div class="head">
				<h2>Manual check — {store.name}</h2>
				{#if data.canRun}
					<form method="POST" action="?/check&store={store.id}" use:enhance={() => { busy = true; return async ({ update }) => { await update({ reset: false }); busy = false; }; }}>
						<input type="hidden" name="storeId" value={store.id} />
						<button class="adm-btn" type="submit" disabled={busy || !store.checkable}>{busy ? 'Checking Amazon… (up to a minute)' : 'Run check now'}</button>
					</form>
				{/if}
			</div>
			<p class="adm-muted small">Reads from Amazon for this store only and saves the result here. The Account Health report takes Amazon a few minutes: the first click requests it, a later click collects it.</p>
			{#if !data.canRun}<p class="adm-muted small">Your role can view results but not start a check.</p>{/if}
			{#if !store.checkable}<p class="adm-null">This store has no Amazon (SP-API) connection to check.</p>{/if}
			{#if problem}<div class="adm-alert error">{problem}</div>{/if}
			{#if form && 'status' in form}<div class="adm-alert {form.status === 'succeeded' ? 'ok' : 'error'}">Check {form.status}.</div>{/if}
			<dl class="adm-kv">
				<dt>Marketplaces</dt><dd>{store.marketplaces ?? '—'}</dd>
				<dt>Seller ID</dt><dd class="adm-mono">{store.seller_id ?? 'not set'}</dd>
				<dt>Store status the customer sees</dt><dd>{store.spapi_status}</dd>
				<dt>Connected</dt><dd>{when(store.spapi_connected_at)}</dd>
				<dt>Last healthy</dt><dd>{when(store.spapi_healthy_at)}</dd>
				<dt>Authorization renewal due</dt><dd>{when(store.renewal_due_at)}</dd>
				<dt>Current problem</dt><dd>{store.spapi_error ?? 'none'}</dd>
			</dl>
			{#if latestRun}
				<h3>Latest check · {when(latestRun.started_at)} · {latestRun.status}{latestRun.requested_by ? ` · by ${latestRun.requested_by}` : ''}</h3>
				<RunTrace run={latestRun} />
			{:else}<p class="adm-null">No manual check has been run for this store.</p>{/if}
		</div>

		<div class="adm-card">
			<h2>Findings ({detail.findings.filter((f) => f.status !== 'resolved').length} active)</h2>
			<p class="adm-muted small"><strong>open</strong> = would become a Case if customer-facing mode were on. <strong>review</strong> = recorded for a person to judge.</p>
			{#if detail.findings.length === 0}<p class="adm-null">Nothing detected yet.</p>{:else}
				<div class="adm-table-wrap"><table class="adm-table">
					<thead><tr><th scope="col">Finding</th><th scope="col">Severity</th><th scope="col">Confidence</th><th scope="col">Status</th><th scope="col">Seen</th><th scope="col">First / last</th></tr></thead>
					<tbody>{#each detail.findings as f}
						<tr>
							<td><strong>{f.title}</strong><div class="adm-muted small">{f.issue_type}</div>
								<details><summary>Details and evidence</summary><p class="small">{f.summary ?? ''}</p><pre class="adm-pre">{JSON.stringify(f.evidence, null, 2)}</pre></details></td>
							<td><span class="pill" style="background:{tone(f.severity)[0]};color:{tone(f.severity)[1]}">{f.severity}</span></td>
							<td>{f.confidence}</td>
							<td>{f.status}{#if f.resolved_at}<div class="adm-muted small">{when(f.resolved_at)}</div>{/if}</td>
							<td>{f.occurrences}×</td>
							<td class="small">{when(f.first_seen_at)}<br />{when(f.last_seen_at)}</td>
						</tr>
					{/each}</tbody>
				</table></div>
			{/if}
		</div>

		<div class="adm-card">
			<h2>Change history</h2>
			{#if detail.changes.length === 0}<p class="adm-null">No changes recorded yet. A change appears when a check sees something different from the check before.</p>{:else}
				<div class="scroll"><table class="adm-table">
					<thead><tr><th scope="col">When</th><th scope="col">Area</th><th scope="col">What</th><th scope="col">Before</th><th scope="col">After</th></tr></thead>
					<tbody>{#each detail.changes as c}<tr><td class="small">{when(c.occurred_at)}</td><td>{c.area}</td><td>{c.subject}</td><td>{c.old_value ?? '—'}</td><td>{c.new_value ?? '—'}</td></tr>{/each}</tbody>
				</table></div>
			{/if}
		</div>

		<div class="adm-card">
			<h2>Account health by marketplace</h2>
			{#if !performance?.marketplaces?.length}<p class="adm-null">No Account Health report collected yet.</p>{:else}
				<div class="adm-table-wrap"><table class="adm-table">
					<thead><tr><th scope="col">Marketplace</th><th scope="col">Status</th><th scope="col">Rating</th><th scope="col">Order defect</th><th scope="col">Late shipment</th><th scope="col">Cancel</th><th scope="col">Valid tracking</th><th scope="col">On-time delivery</th><th scope="col">Policy violations</th></tr></thead>
					<tbody>{#each performance.marketplaces as m}
						<tr><td class="adm-mono">{m.marketplaceId}</td><td>{m.accountStatus ?? '—'}</td><td>{m.ahrScore ?? '—'} {m.ahrStatus ?? ''}</td>
							<td>{#each m.odr as o}<div>{o.channel}: {pct(o)}</div>{/each}</td><td>{pct(m.lsr)}</td><td>{pct(m.pfcr)}</td><td>{pct(m.vtr)}</td><td>{pct(m.otdr)}</td><td class="small">{violations(m)}</td></tr>
					{/each}</tbody>
				</table></div>
			{/if}
			<h3>Latest saved data</h3>
			{#if detail.snapshots.length === 0}<p class="adm-null">Nothing saved yet.</p>{/if}
			{#each detail.snapshots as x}
				<details><summary>{SNAPSHOT[x.kind] ?? x.kind} · {when(x.captured_at)} · {x.total} saved</summary><pre class="adm-pre">{JSON.stringify(x.data, null, 2)}</pre></details>
			{/each}
		</div>

		<div class="adm-card">
			<h2>Connection history</h2>
			{#if detail.events.length === 0}<p class="adm-null">No connection changes recorded.</p>{:else}
				<table class="adm-table"><thead><tr><th scope="col">When</th><th scope="col">Channel</th><th scope="col">Event</th><th scope="col">Before → after</th><th scope="col">Detail</th></tr></thead>
					<tbody>{#each detail.events as e}<tr><td class="small">{when(e.occurred_at)}</td><td>{e.channel}</td><td>{e.event}</td><td>{e.previous_status ?? '—'} → {e.new_status}</td><td class="small">{e.detail ?? ''}</td></tr>{/each}</tbody></table>
			{/if}
			<h3>Report requests to Amazon</h3>
			{#if detail.reports.length === 0}<p class="adm-null">None.</p>{:else}
				<table class="adm-table"><thead><tr><th scope="col">Report</th><th scope="col">Status</th><th scope="col">Requested</th><th scope="col">Completed</th><th scope="col">Error</th></tr></thead>
					<tbody>{#each detail.reports as r}<tr><td class="adm-mono">{r.report_type}</td><td>{r.status}</td><td class="small">{when(r.requested_at)}</td><td class="small">{when(r.completed_at)}</td><td class="small">{r.error ?? ''}</td></tr>{/each}</tbody></table>
			{/if}
			<h3>Notification subscriptions</h3>
			{#if detail.subscriptions.length === 0}<p class="adm-null">None checked. This needs SPN_ENABLED and the AWS setup.</p>{:else}
				<table class="adm-table"><thead><tr><th scope="col">Type</th><th scope="col">Status</th><th scope="col">Verified</th><th scope="col">Problem</th></tr></thead>
					<tbody>{#each detail.subscriptions as x}<tr><td class="adm-mono">{x.notification_type}</td><td>{x.status}</td><td class="small">{when(x.last_verified_at)}</td><td class="small">{x.last_error ?? ''}</td></tr>{/each}</tbody></table>
			{/if}
			<h3>Notifications received from Amazon</h3>
			{#if detail.notifications.length === 0}<p class="adm-null">None received.</p>{:else}
				{#each detail.notifications as n}
					<details><summary>{n.notification_type} · {when(n.event_time ?? n.received_at)} · {n.processed_at ? 'processed' : 'waiting for a scan'}</summary><pre class="adm-pre">{JSON.stringify(n.payload, null, 2)}</pre></details>
				{/each}
			{/if}
		</div>

		<div class="adm-card">
			<h2>Manual check history</h2>
			{#if detail.runs.length === 0}<p class="adm-null">None.</p>{:else}
				{#each detail.runs as r (r.id)}
					<details><summary>{when(r.started_at)} · {r.status} · {r.requested_by ?? ''}</summary><RunTrace run={r} /></details>
				{/each}
			{/if}
		</div>
	{/if}

	<div class="adm-card">
		<h2>Scheduled runs (all accounts)</h2>
		{#if data.scheduled.length === 0}<p class="adm-null">No scheduled run has happened. Nothing is calling the monitor jobs in this environment.</p>{:else}
			<table class="adm-table"><thead><tr><th scope="col">Started</th><th scope="col">Job</th><th scope="col">Status</th><th scope="col">Dry run</th><th scope="col">Counters</th></tr></thead>
				<tbody>{#each data.scheduled as r}<tr><td class="small">{when(r.started_at)}</td><td>{r.job}</td><td>{r.status}{#if r.error}<div class="small">{r.error}</div>{/if}</td><td>{r.dry_run ? 'yes' : 'no'}</td><td><details><summary>show</summary><pre class="adm-pre">{JSON.stringify(r.stats, null, 2)}</pre></details></td></tr>{/each}</tbody></table>
		{/if}
		<h3>Monitor errors for this account</h3>
		{#if data.errors.length === 0}<p class="adm-null">None.</p>{:else}
			<table class="adm-table"><tbody>{#each data.errors as e}<tr><td class="small">{when(e.at)}</td><td>{e.source} / {e.operation}</td><td class="small">{e.message}</td></tr>{/each}</tbody></table>
		{/if}
	</div>
{/if}

<div class="adm-card">
	<h2>What we track and how</h2>
	<ul class="small">
		<li><strong>Connection</strong>: asks Amazon for a fresh access token with the seller's grant, then lists the seller's marketplaces. Rejected grant or access denied = <em>lost</em>; throttling, Amazon errors or network = <em>degraded</em>, and lost after repeated failures.</li>
		<li><strong>Account Health</strong>: Amazon's seller performance report (status, health rating, defect / shipping / tracking rates, policy violation counts), requested at most every {s.reportMaxAgeHours} hours.</li>
		<li><strong>Listings</strong>: listings that currently have errors, with Amazon's issue codes and enforcement actions (North American marketplaces, limited pages per check).</li>
		<li><strong>Claims and chargebacks</strong>: new A-to-z claims and chargebacks from the Finances API, from the first check onward.</li>
		<li><strong>Marketplaces</strong>: whether the seller participates and has suspended listings.</li>
		<li><strong>Changes</strong>: each check is compared with the one before; differences go to Change history.</li>
		<li><strong>Not collected</strong>: buyer names, addresses or messages. Access tokens are never shown or written to this log.</li>
	</ul>
	<details><summary>All {data.catalog.length} case types: what can be detected</summary>
		<p class="adm-muted small">auto = clear Amazon signal · signal = indirect hint · context = adds evidence only · none = not available from Amazon. Source phase 1 is built; 2 and 3 are not collected yet.</p>
		<div class="adm-table-wrap"><table class="adm-table">
			<thead><tr><th scope="col">Case type</th><th scope="col">Coverage</th><th scope="col">How it is detected</th><th scope="col">Evidence and sources</th></tr></thead>
			<tbody>{#each data.catalog as t}
				<tr><td><strong>{t.label}</strong></td><td>{t.coverage}{t.autoCase ? ' · auto-case' : ''}</td>
					<td class="small">{t.detect}{#if t.gaps}<div class="adm-muted">Limit: {t.gaps}</div>{/if}</td>
					<td class="small">{t.evidence.join('; ')}<div class="adm-muted">{t.sources.map((x) => `${x.label} (phase ${x.phase})`).join(', ')}</div></td></tr>
			{/each}</tbody>
		</table></div>
	</details>
</div>

<style>
	.head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
	.head h2 { margin: 0; }
	h3 { font-size: 14px; margin: 18px 0 8px; }
	.small { font-size: 12px; }
	.pill { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 12px; font-weight: 600; }
	tr.selected { background: var(--orange-lt); }
	.scroll { max-height: 420px; overflow: auto; }
	summary { cursor: pointer; margin: 4px 0; font-size: 13px; }
	li { margin-bottom: 6px; }
</style>
