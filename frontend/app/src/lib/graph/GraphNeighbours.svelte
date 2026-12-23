<script lang="ts">
	/** The nodes one node relates to, in its detail, a line each, read on from the node's own name the way the relationship
	 *  runs ("→ sailed to Karlskrona", "← Cecilia Falk serves"), and under it what it says, which the canvas says only of the
	 *  line pointed at. */
	import { Button } from '@ui-kit/core/button';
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
		onrows,
	}: {
		heading: string;
		neighbours: readonly Neighbour[];
		/** How many more there are than those listed. */
		more?: number;
		onpick: (neighbour: Neighbour) => void;
		/** List the rows of those listed. */
		onrows: (ids: readonly string[]) => void;
	} = $props();

	/** The most said of one of them: past it the viewer answers only that there is more. */
	const MOST_SAID = 10;

	const id = $props.id();
</script>

{#if neighbours.length > 0}
	<div class="mt-3 flex items-center justify-between gap-2">
		<h3 id="{id}-heading" class="text-muted-foreground text-xs">{heading}</h3>
		<Button
			variant="ghost"
			size="xs"
			class="text-muted-foreground -mr-2"
			title="List the rows of those named here"
			onclick={() => onrows([...new Set(neighbours.map(({ id }) => id))])}>List their rows</Button
		>
	</div>
	<ul class="-mx-1.5 flex flex-col text-xs" aria-labelledby="{id}-heading">
		{#each neighbours as neighbour, i (`${neighbour.id}-${neighbour.out}`)}
			{@const { name, out, relation, said, icon, color } = neighbour}
			{@const says = [...(relation ? ['relation'] : []), ...(said.length > 0 ? ['said'] : [])]}
			{#snippet called(room: string)}
				{#if relation}<span
						id="{id}-{i}-relation"
						class={['text-muted-foreground truncate', room]}
						title={relation}>{relation}</span
					>{/if}
			{/snippet}
			<li>
				<button
					type="button"
					class="text-foreground hover:bg-muted/60 focus-visible:ring-ring/50 flex w-full items-baseline gap-1.5 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-3"
					aria-labelledby="{id}-{i}-way {id}-{i}-name"
					aria-describedby={says.map((what) => `${id}-${i}-${what}`).join(' ') || undefined}
					onclick={() => onpick(neighbour)}
				>
					<span class="text-muted-foreground" aria-hidden="true">{out ? '→' : '←'}</span><span
						id="{id}-{i}-way"
						class="sr-only">{out ? 'to' : 'from'}</span
					>
					{#if out}{@render called('max-w-1/2 shrink-0')}{/if}
					{#if icon}<span class="flex shrink-0 self-center" style:color
							><TypeIcon name={icon} /></span
						>{/if}
					<span id="{id}-{i}-name" class="min-w-0 break-words">{name}</span>
					{#if !out}{@render called('min-w-0 flex-1')}{/if}
				</button>
				{#if said.length > 0}
					<div
						id="{id}-{i}-said"
						class="text-muted-foreground flex flex-col gap-0.5 pr-1.5 pb-1.5 pl-6"
					>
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
