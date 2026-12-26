<script lang="ts">
	/** What the relationships between two nodes say (`told`): the first of it, and that there is more. */
	let {
		said,
		most,
		class: look = 'break-words',
	}: { said: readonly string[]; most: number; class?: string } = $props();
</script>

{#each said.slice(0, most) as words (words)}<p class={look}>{words}</p>{/each}
{#if said.length > most}<p class="text-muted-foreground">and more</p>{/if}
