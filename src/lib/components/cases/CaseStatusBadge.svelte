<script lang="ts">
	/**
	 * A case's status as every page shows it: the label and colour of its status
	 * group (see $lib/cases/case-status), never the raw Salesforce value.
	 */
	import Badge from '$lib/components/ui/Badge.svelte';
	import { caseStatusBadge } from '$lib/cases/case-status';

	/** Case.Status */
	export let status: string;
	/** Case.IsClosed, when loaded: decides statuses the mapping doesn't list. */
	export let isClosed: boolean | null | undefined = undefined;

	$: badge = caseStatusBadge({ Status: status, isClosed });
</script>

<Badge variant={badge.variant}>{badge.label}</Badge>
