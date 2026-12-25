<script lang="ts">
	/**
	 * What is known of an item, in one quiet line under its title: each value after the word it is declared under, so a
	 * count or a length is never a bare number; `span` is its stretch of a recording, which says itself.
	 */
	let {
		facts,
		span = null,
	}: {
		facts: readonly { field: string; label: string; value: string }[];
		span?: string | null;
	} = $props();
</script>

{#if span !== null || facts.length > 0}
	<span
		class="text-muted-foreground flex max-w-full shrink-0 items-center gap-x-3 truncate text-xs tabular-nums"
	>
		{#if span !== null}<span class="text-foreground shrink-0">{span}</span>{/if}
		{#each facts as fact (fact.field)}
			<span class="truncate" title="{fact.label}: {fact.value}"
				>{fact.label} <span class="text-foreground">{fact.value}</span></span
			>
		{/each}
	</span>
{/if}
