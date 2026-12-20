<script lang="ts">
	import { enhance } from '$app/forms';
	import { useAdminTime } from '$lib/admin/tz';
	import type { ActionData, PageData } from './$types';
	export let data: PageData;
	export let form: ActionData;
	const { fmt } = useAdminTime();

	$: when = (v: Date | string | null | undefined) => (v ? $fmt(v) : '—');
	$: i = data.detail.issue;
	$: ref = data.detail.reference;
	$: events = data.detail.events;
	type Enriched = {
		enrichedAt: string; lines: string[];
		items?: { sku: string; asin: string | null; imageUrl: string | null }[];
		itemsTotal?: number; kind?: string; reportsUsed?: number;
		unavailable: { section: string; status: number | null; subject: string }[];
	};
	$: enrichment = ((i.evidence as { enrichment?: Enriched } | null)?.enrichment ?? null);
	$: reason = ((i.evidence as { reason?: { rule: string; detail: string; observed?: unknown; threshold?: unknown } } | null)?.reason ?? null);
	const TONE: Record<string, [string, string]> = {
		critical: ['#FEE2E2', '#b91c1c'], high: ['#FFEDD5', '#c2410c'], medium: ['#FEF3C7', '#92400e'], low: ['#E0F2FE', '#075985']
	};
	$: tone = TONE[i.severity] ?? ['#F1F5F9', '#475569'];
	const EVENT_LABEL: Record<string, string> = {
		detected: 'Detected', updated: 'Updated', severity_changed: 'Severity changed', escalated: 'Escalated', evidence_added: 'New evidence',
		resolved: 'Resolved', reopened: 'Reopened', suppressed: 'Suppressed', synced_to_sf: 'Synced to Salesforce', sf_update_sent: 'Salesforce updated',
		sf_error: 'Salesforce error', enriched: 'Extra detail collected', note: 'Note'
	};
	const show = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v));
	let busy = false;
	$: sync = data.sync;
	$: preview = data.preview;
	$: problem = form && 'error' in form ? String(form.error) : null;
	$: done = form && 'done' in form ? String(form.done) : null;
	$: synced = !!i.sfdc_case_id;
	$: canSync = !synced && ['open', 'review'].includes(i.status);
	const DONE: Record<string, string> = {
		'spapi.issue.sync': 'Sent to Salesforce.', 'spapi.issue.refresh': 'Salesforce Case updated.', 'spapi.issue.status': 'Case status read from Salesforce.', 'spapi.issue.suppress': 'Issue suppressed.', 'spapi.issue.restore': 'Issue moved back to review.'
	};
	const actorLabel = (a: string) => (a.startsWith('admin:') ? `admin ${a.slice(6)}` : a);
</script>

<svelte:head><title>{i.title} — SP-API Issues</title></svelte:head>
<p class="small"><a href="/admin/spapi-issues">← All issues</a></p>
<h1 class="adm-h1">{i.title}</h1>
<p class="adm-sub">
	{i.type_label} · <a href={`/admin/accounts/${i.account_id}/spapi?store=${i.store_id}`}>{i.store_name}</a>{#if i.account_name} ({i.account_name}){/if}
</p>

<div class="adm-card">
	<dl class="adm-kv">
		<dt>Severity</dt><dd><span class="pill" style="background:{tone[0]};color:{tone[1]}">{i.severity}</span> · {i.confidence} confidence</dd>
		<dt>Status</dt><dd>{i.status.replace('_', ' ')}{#if i.resolved_at} · {when(i.resolved_at)}{/if}</dd>
		<dt>First / last seen</dt><dd>{when(i.first_seen_at)} · {when(i.last_seen_at)} · seen {i.occurrences}×</dd>
		<dt>Salesforce</dt><dd>{#if i.sfdc_case_id}Case <span class="adm-mono">{i.sfdc_case_id}</span>{#if i.case_created_at} · created {when(i.case_created_at)}{/if}{:else}<span class="adm-muted">Not synced.</span>{/if}{#if i.last_case_error}<div class="err small">Last error: {i.last_case_error} ({i.case_attempts} attempt(s))</div>{/if}</dd>
		<dt>Data from</dt><dd>{i.sources.join(', ') || '—'}</dd>
	</dl>
</div>


<div class="adm-card">
	<h2>Salesforce</h2>
	{#if problem}<div class="adm-alert" role="alert">{problem}</div>{/if}
	{#if done}<div class="ok" role="status">{DONE[done] ?? 'Done.'}</div>{/if}
	{#if synced}
		<p>Case <span class="adm-mono">{i.sfdc_case_id}</span>
			{#if i.sf_sync_origin === 'admin'}· sent by an admin {when(i.sf_synced_at)}. The Amazon section of the Case is kept current automatically{sync.updatesOn ? '' : ' (currently switched off)'}.{:else if i.status === 'linked_existing'}· linked to a Case that already existed. Its description is not changed.{:else}· opened by the scan.{/if}
		</p>
		{#if i.sf_last_sent_at}<p class="small adm-muted">Last update sent {when(i.sf_last_sent_at)}.</p>{/if}
		<dl class="adm-kv">
			<dt>Case status</dt><dd>{#if i.sf_status_checked_at}{i.sf_case_status ?? 'unknown'}{#if i.sf_case_closed} · <strong>closed</strong>{i.sf_case_closed_at ? ` ${when(i.sf_case_closed_at)}` : ''}{/if}{:else}<span class="adm-muted">Not read yet.</span>{/if}</dd>
			{#if i.sf_case_owner}<dt>Owner</dt><dd>{i.sf_case_owner}</dd>{/if}
			{#if i.sf_case_modified_at}<dt>Case last changed</dt><dd>{when(i.sf_case_modified_at)}</dd>{/if}
			{#if i.sf_status_checked_at}<dt>Read from Salesforce</dt><dd>{when(i.sf_status_checked_at)}</dd>{/if}
		</dl>
		{#if i.sf_case_closed && i.status !== 'resolved'}<p class="err small">The Case is closed but Amazon still reports this issue. Check whether it needs a new Case.</p>{/if}
		{#if i.sf_status_error}<p class="err small">Status read problem: {i.sf_status_error}</p>{/if}
		{#if i.sf_update_error}<p class="err small">Last update problem: {i.sf_update_error}</p>{/if}
		{#if sync.canAct}
			<form method="POST" action="?/status" use:enhance={() => { busy = true; return async ({ update }) => { await update(); busy = false; }; }}>
				<button class="adm-btn secondary" disabled={busy}>Read Case status now</button>
			</form>
		{/if}
		{#if i.sf_sync_origin === 'admin' && sync.canAct}
			<form method="POST" action="?/refresh" use:enhance={() => { busy = true; return async ({ update }) => { await update(); busy = false; }; }}>
				<button class="adm-btn" disabled={busy || !!sync.blocked && !sync.updatesOn}>Update the Case now</button>
			</form>
		{/if}
	{:else}
		{#if sync.blocked}<p class="small"><strong>Sending is blocked:</strong> {sync.blocked}</p>{/if}
		<p class="small adm-muted">Syncing creates a Salesforce Case that the customer can see in their Cases tab, with Origin <span class="adm-mono">WebApp-Api-Salesforce</span>. Check the preview first.</p>
		<div class="actions">
			<a class="adm-btn secondary" href="?preview=1">Preview what would be sent</a>
			{#if sync.canAct && canSync}
				<form method="POST" action="?/sync" use:enhance={() => { busy = true; return async ({ update }) => { await update(); busy = false; }; }}>
					<button class="adm-btn" disabled={busy || !!sync.blocked}>Sync to Salesforce</button>
				</form>
				<form method="POST" action="?/suppress" use:enhance={() => { busy = true; return async ({ update }) => { await update(); busy = false; }; }}>
					<button class="adm-btn secondary" disabled={busy}>Not an issue: suppress</button>
				</form>
			{:else if sync.canAct && i.status === 'suppressed'}
				<form method="POST" action="?/restore" use:enhance={() => { busy = true; return async ({ update }) => { await update(); busy = false; }; }}>
					<button class="adm-btn secondary" disabled={busy}>Move back to review</button>
				</form>
			{/if}
		</div>
		{#if !sync.canAct}<p class="small adm-muted">Your role can read this page but not send anything.</p>{/if}
	{/if}
	{#if i.last_case_error}<p class="err small">Last Case error: {i.last_case_error} ({i.case_attempts} attempt(s))</p>{/if}
	{#if preview}
		<h3>Preview</h3>
		{#if preview.unlinked}<p class="err small">{preview.unlinked}</p>{/if}
		<dl class="adm-kv">
			<dt>Subject</dt><dd>{preview.subject}</dd>
			<dt>Origin</dt><dd class="adm-mono">{preview.origin}</dd>
			<dt>Priority</dt><dd>{preview.priority}</dd>
		</dl>
		<pre class="adm-pre">{preview.description}</pre>
	{/if}
</div>

<div class="adm-card">
	<h2>Why we found it</h2>
	{#if reason}
		<p><strong>{reason.detail}</strong></p>
		<dl class="adm-kv">
			<dt>Rule</dt><dd class="adm-mono">{reason.rule}</dd>
			<dt>Observed</dt><dd>{show(reason.observed)}</dd>
			<dt>Threshold</dt><dd>{show(reason.threshold)}</dd>
		</dl>
	{:else}<p class="adm-null">This issue was found before reasons were recorded.</p>{/if}
	{#if i.summary}<p class="small adm-muted">{i.summary}</p>{/if}
</div>

<div class="adm-card">
	<h2>Collected from Amazon</h2>
	{#if enrichment}
		<p class="small adm-muted">{#if enrichment.kind === 'account_health'}Built {when(enrichment.enrichedAt)} from {enrichment.reportsUsed ?? 0} saved Account Health report(s) and status notifications; no new Amazon call was needed.{:else}Looked up {when(enrichment.enrichedAt)} for {enrichment.items?.length ?? 0} of {enrichment.itemsTotal ?? 0} item(s).{/if} This is copied into the Salesforce Case.</p>
		<pre class="adm-pre">{enrichment.lines.join('\n')}</pre>
		{#if (enrichment.unavailable ?? []).some((u) => u.status === 403)}<p class="small err">Amazon denied some lookups (HTTP 403). The app probably lacks the role for them (Product Listing, Finance and Accounting, or Inventory and Order Tracking), or this seller must authorize again.</p>{/if}
	{:else if data.detail.enrichable}
		<p class="adm-null">Not collected yet. It is collected during the next scan or manual check{i.status === 'resolved' ? ', but this issue is resolved' : ''}.</p>
	{:else}
		<p class="adm-null">No extra lookups exist for this type of issue yet. The evidence below is everything the scan collected.</p>
	{/if}
</div>

<div class="adm-card">
	<h2>Where to look in Amazon</h2>
	<p><a href={ref.mainLink.url} target="_blank" rel="noopener noreferrer">{ref.mainLink.label} ↗</a></p>
	{#if ref.directLinks.length}<p class="small">{#each ref.directLinks as l, n}{#if n}{' · '}{/if}<a href={l.url} target="_blank" rel="noopener noreferrer">{l.label} ↗</a>{/each}</p>{/if}
	<h3>Quick steps</h3>
	<ol class="steps">{#each ref.steps as step}<li>{step}</li>{/each}</ol>
	<h3>Notes</h3>
	<ul class="steps">{#each ref.notes as n}<li>{n}</li>{/each}</ul>
	{#if !ref.verified}<p class="small adm-muted">Draft steps: menu names have not been confirmed in Seller Central yet. Correct this page's text in the code if Amazon's menus differ.</p>{/if}
</div>

<div class="adm-card">
	<h2>History ({events.length})</h2>
	{#if events.length === 0}<p class="adm-null">No history recorded for this issue. History starts when the issue is next seen after migration 054.</p>{:else}
		<ol class="timeline">{#each events as e}
			<li>
				<div><strong>{EVENT_LABEL[e.event_type] ?? e.event_type}</strong> <span class="adm-muted small">· {when(e.occurred_at)} · {actorLabel(e.actor)}</span></div>
				{#if (e.reason as { detail?: string } | null)?.detail}<div class="small">{(e.reason as { detail: string }).detail}</div>{/if}
				{#if e.before || e.after}<div class="small adm-muted">{#if e.before}before: <span class="adm-mono">{show(e.before)}</span>{/if}{#if e.before && e.after} → {/if}{#if e.after}after: <span class="adm-mono">{show(e.after)}</span>{/if}</div>{/if}
				{#if e.source_ref}<details class="small"><summary>Source</summary><pre class="adm-pre">{JSON.stringify(e.source_ref, null, 2)}</pre></details>{/if}
			</li>
		{/each}</ol>
	{/if}
</div>

<div class="adm-card">
	<h2>Evidence</h2>
	<details><summary>Show the stored evidence</summary><pre class="adm-pre">{JSON.stringify(i.evidence, null, 2)}</pre></details>
</div>

{#if data.detail.related.length}
	<div class="adm-card">
		<h2>Other active issues on this store</h2>
		<ul class="steps">{#each data.detail.related as r}<li><a href={`/admin/spapi-issues/${r.id}`}>{r.title}</a> <span class="adm-muted">· {r.severity} · {r.status.replace('_', ' ')}</span></li>{/each}</ul>
	</div>
{/if}

<style>
	.pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
	.small { font-size: 12px; }
	.err { color: #b91c1c; }
	h3 { font-size: 13px; margin: 12px 0 6px; }
	.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
	.ok { background: #DCFCE7; color: #166534; border-radius: 8px; padding: 8px 12px; margin-bottom: 10px; font-size: 13px; }
	.secondary { background: #fff; border: 1.5px solid var(--grey-line); }
	.steps { margin: 0; padding-left: 20px; font-size: 13px; display: grid; gap: 4px; }
	.timeline { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
	.timeline li { border-left: 3px solid var(--grey-line); padding-left: 12px; }
</style>
