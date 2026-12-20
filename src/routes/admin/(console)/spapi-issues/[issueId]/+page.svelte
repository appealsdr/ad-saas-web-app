<script lang="ts">
	import { useAdminTime } from '$lib/admin/tz';
	import type { PageData } from './$types';
	export let data: PageData;
	const { fmt } = useAdminTime();

	$: when = (v: Date | string | null | undefined) => (v ? $fmt(v) : '—');
	$: i = data.detail.issue;
	$: ref = data.detail.reference;
	$: events = data.detail.events;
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
	.steps { margin: 0; padding-left: 20px; font-size: 13px; display: grid; gap: 4px; }
	.timeline { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
	.timeline li { border-left: 3px solid var(--grey-line); padding-left: 12px; }
</style>
