<script lang="ts">
	import type { RunRow } from '$lib/server/amazon_monitor/admin-view';
	export let run: Pick<RunRow, 'trace' | 'stats' | 'error'>;
	const TONE: Record<string, [string, string]> = { ok: ['#DCFCE7', '#15803d'], info: ['#E0E7FF', '#3730a3'], warn: ['#FEF3C7', '#92400e'], error: ['#FEE2E2', '#b91c1c'] };
</script>

{#if run.error}<div class="adm-alert error">{run.error}</div>{/if}
{#if run.trace}
	<table class="adm-table">
		<thead><tr><th scope="col">Step</th><th scope="col">Result</th><th scope="col">What happened</th></tr></thead>
		<tbody>{#each run.trace.steps as s}
			<tr><td>{s.step}</td><td><span class="pill" style="background:{TONE[s.status][0]};color:{TONE[s.status][1]}">{s.status}</span></td><td>{s.message}</td></tr>
		{/each}</tbody>
	</table>
	<h4>Calls made to Amazon ({run.trace.calls.length})</h4>
	{#if run.trace.calls.length}
		<div class="adm-table-wrap"><table class="adm-table">
			<thead><tr><th scope="col">Operation</th><th scope="col">Request</th><th scope="col">HTTP</th><th scope="col">ms</th><th scope="col">Error</th></tr></thead>
			<tbody>{#each run.trace.calls as c}
				<tr><td>{c.operation}</td><td class="adm-mono">{c.method} {c.path}</td><td>{c.status ?? 'no response'}</td><td>{c.ms}</td><td class="adm-mono">{c.error ?? ''}</td></tr>
			{/each}</tbody>
		</table></div>
	{:else}<p class="adm-null">None.</p>{/if}
{/if}
<details><summary>Counters</summary><pre class="adm-pre">{JSON.stringify(run.stats, null, 2)}</pre></details>

<style>
	.pill { padding: 2px 8px; border-radius: 99px; font-size: 12px; font-weight: 600; }
	h4 { margin: 14px 0 6px; font-size: 13px; }
	summary { cursor: pointer; margin: 8px 0; font-size: 13px; }
</style>
