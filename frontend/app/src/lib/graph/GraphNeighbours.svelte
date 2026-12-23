<script lang="ts">
	/** The nodes one node relates to, in its detail: which way each relationship runs and what it says, which the canvas
	 *  says only of the line pointed at. */
	import Sayings from './Sayings.svelte';
	import TypeIcon from './TypeIcon.svelte';
	import type { TypeIconName } from './type-icons.ts';

	interface Neighbour {
		id: string;
		name: string;
		/** Whether the relationship runs to it, not from it. */
		out: boolean;
		/** What the relationship is called, empty for no word of it, and what it says. */
		relation: string;
		said: readonly string[];
		/** Its type's icon, and the CSS colour of it. */
		icon?: TypeIconName;
		color?: string;
	}

	let {
		heading,
		neighbours,
		more = 0,
		onpick,
	}: {
		heading: string;
		neighbours: readonly Neighbour[];
		/** How many more there are than those listed. */
		more?: number;
		onpick: (neighbour: Neighbour) => void;
	} = $props();

	/** The most said of one of them: past it the viewer answers only that there is more. */
	const MOST_SAID = 10;

	const id = $props.id();
</script>

{#if neighbours.length > 0}
	<h3 id="{id}-heading" class="text-muted-foreground mt-4 mb-1 text-xs">{heading}</h3>
	<ul class="flex flex-col gap-0.5 text-xs" aria-labelledby="{id}-heading">
		{#each neighbours as neighbour, i (`${neighbour.id}-${neighbour.out}`)}
			{@const { name, out, relation, said, icon, color } = neighbour}
			{@const worded = relation !== '' || said.length > 0}
			<li>
				<button
					type="button"
					class="text-foreground hover:bg-muted/60 focus-visible:ring-ring/50 flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-3"
					aria-describedby={worded ? `${id}-${i}` : undefined}
					onclick={() => onpick(neighbour)}
				>
					<span class="text-muted-foreground" aria-hidden="true">{out ? '→' : '←'}</span><span
						class="sr-only">{out ? 'to ' : 'from '}</span
					>
					{#if icon}<span class="flex shrink-0" style:color><TypeIcon name={icon} /></span>{/if}
					<span class="min-w-0 break-words">{name}</span>
				</button>
				{#if worded}
					<div id="{id}-{i}" class="text-muted-foreground flex flex-col gap-0.5 pr-1.5 pb-1.5 pl-6">
						{#if relation}<p>{relation}</p>{/if}
						<Sayings {said} most={MOST_SAID} />
					</div>
				{/if}
			</li>
		{/each}
	</ul>
	{#if more > 0}<p class="text-muted-foreground mt-1 text-xs">
			and {more.toLocaleString()} more
		</p>{/if}
{/if}
