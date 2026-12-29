<script lang="ts">
	import { page } from '$app/stores';
	import RecordDetail from '$lib/components/admin/RecordDetail.svelte';
	import { invalidateAll } from '$app/navigation';
	import CaseAssignment from '$lib/components/cases/CaseAssignment.svelte';
	import type { ActionData, PageData } from './$types';
	export let data: PageData;
	export let form: ActionData;
</script>

<svelte:head><title>Case {data.number} — Admin</title></svelte:head>
<RecordDetail title={`Case ${data.number}`} kindLabel="Case" recordId={data.id} groups={data.groups}
	sfObject="Case" sfId={data.id} sfState="synced" sfUrl={data.sfUrl} showEdit={false} showDelete={false}
	backHref="/admin/accounts/{$page.params.accountId}/cases" backLabel="Back to cases">
	{#if data.store}<p class="adm-muted">Store: <a href="/admin/accounts/{$page.params.accountId}/records/store/{data.store.id}">{data.store.name}</a></p>{/if}
	{#if data.store && data.canAssign}
		<CaseAssignment assignee={data.assignee} contacts={data.contacts} canInvitePerson askReason
			noteHint="optional — sent in their email, not posted in the case chat"
			successMessage={form && 'ok' in form ? form.ok : undefined}
			errorMessage={form && 'error' in form ? form.error : undefined}
			onMutated={invalidateAll} />
	{:else if data.store}
		<p class="adm-muted">Assigned to: {data.assignee?.name ?? 'Nobody'}</p>
	{/if}
</RecordDetail>
