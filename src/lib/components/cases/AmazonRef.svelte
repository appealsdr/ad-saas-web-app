<script lang="ts">
	/** An order ID (opens in Seller Central) or ASIN (opens the product page) as a link; "—" when empty. */
	import { amazonRefParts, type AmazonRefKind } from '$lib/cases/amazon-links';

	export let kind: AmazonRefKind;
	export let value: string | null | undefined;
	export let marketplaces: string | null | undefined = undefined;
</script>

{#if value}{#each amazonRefParts(kind, value, marketplaces) as p}{#if p.href}<a
				href={p.href}
				target="_blank"
				rel="noopener noreferrer"
				title={kind === 'order' ? 'Open order in Seller Central' : 'Open product on Amazon'}
				on:click|stopPropagation>{p.text}</a>{:else}{p.text}{/if}{/each}{:else}—{/if}

<style>
	a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
	a:hover { color: var(--orange); }
</style>
