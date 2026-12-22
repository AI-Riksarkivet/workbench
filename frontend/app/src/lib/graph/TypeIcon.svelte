<script lang="ts">
	/** An entity type's icon, the same shape the graph's canvas draws in the type's nodes (`type-icons.ts`). */
	import { TYPE_ICONS, type TypeIconName } from './type-icons.ts';

	let { name, class: className = 'size-3' }: { name: TypeIconName; class?: string } = $props();
</script>

<svg
	class={className}
	viewBox="0 0 24 24"
	fill="none"
	stroke="currentColor"
	stroke-width="2.4"
	stroke-linecap="round"
	stroke-linejoin="round"
	aria-hidden="true"
>
	{#each TYPE_ICONS[name] as path (path)}<path d={path} />{/each}
</svg>
