<script lang="ts">
	/**
	 * A graph's legend: the types its nodes are of, each in its colour with its icon and how many there are, the most
	 * first. Pressing one shows it alone (the others dim), and pressing it again shows every type.
	 */
	import TypeIcon from './TypeIcon.svelte';
	import type { TypeIconName } from './type-icons.ts';

	let {
		entries,
		total = entries.length,
		isolated,
		onisolate,
	}: {
		entries: readonly {
			/** The type as the data has it, and what it is called. */
			type: string;
			name: string;
			count: number;
			/** Its CSS colour. */
			color: string;
			icon?: TypeIconName;
		}[];
		/** How many types there are, where more than the entries: the legend says how many it lists. */
		total?: number;
		/** The type shown alone; null shows every one. */
		isolated: string | null;
		onisolate: (type: string | null) => void;
	} = $props();
</script>

<!-- Clear of the zoom controls in the other corner; past two lines it scrolls. -->
<div
	class="border-border bg-card/90 absolute bottom-2 left-2 z-10 flex max-h-16 max-w-[calc(100%-13rem)] flex-wrap items-center gap-0.5 overflow-y-auto rounded-lg border p-1 text-xs shadow-sm backdrop-blur"
	role="group"
	aria-label="Types shown"
	data-over-canvas
>
	{#each entries as { type, name, count, color, icon } (type)}
		{@const alone = isolated === type}
		<button
			type="button"
			class={[
				'focus-visible:ring-ring/50 flex items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors outline-none focus-visible:ring-2',
				alone ? 'bg-secondary text-secondary-foreground' : 'text-foreground hover:bg-muted/60',
				{ 'text-muted-foreground': isolated !== null && !alone },
			]}
			aria-pressed={alone}
			aria-label="Show only {name}, {count.toLocaleString()}"
			title={alone ? 'Show every type' : `Show only ${name}`}
			onclick={() => onisolate(alone ? null : type)}
		>
			<span class="flex" style:color>
				{#if icon}<TypeIcon name={icon} class="size-3.5" />{:else}<span
						class="size-2.5 rounded-full bg-current"
					></span>{/if}
			</span>
			<!-- In a narrow panel an icon says the type, and its name is the tooltip and the button's own. -->
			<span class={['max-w-32 truncate', { 'hidden @2xl:inline': icon }]}>{name}</span>
			<span class="text-muted-foreground font-mono">{count.toLocaleString()}</span>
		</button>
	{/each}
	{#if total > entries.length}
		<span class="text-muted-foreground px-1.5"
			>{entries.length} of {total.toLocaleString()} groups</span
		>
	{/if}
</div>
