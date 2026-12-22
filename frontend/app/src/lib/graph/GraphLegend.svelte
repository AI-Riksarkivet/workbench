<script lang="ts">
	/**
	 * A graph's legend: the types its nodes are of, each in its colour with its icon and how many there are, the most
	 * first. Pressing one shows it alone (the others dim), and pressing it again shows every type. It stands on at most
	 * two whole lines; the types past them are one entry, which counts them and their nodes and lists them when pressed,
	 * so what the legend counts is always every node drawn.
	 */
	import * as Popover from '@ui-kit/core/popover';
	import { observeSize } from '#lib/element-size.ts';
	import { wholeLines } from './legend-fold.ts';
	import TypeIcon from './TypeIcon.svelte';
	import type { TypeIconName } from './type-icons.ts';

	interface Entry {
		/** The type as the data has it, and what it is called. */
		type: string;
		name: string;
		count: number;
		/** Its CSS colour. */
		color: string;
		icon?: TypeIconName;
	}

	let {
		entries,
		isolated,
		onisolate,
	}: {
		entries: readonly Entry[];
		/** The type shown alone; null shows every one. */
		isolated: string | null;
		onisolate: (type: string | null) => void;
	} = $props();

	/** The most entries measured, and drawn: two lines hold fewer on any panel. */
	const MEASURED = 40;
	const LINES = 2;
	/** The gap between entries, `gap-0.5`. */
	const GAP = 2;

	let room = $state(0);
	let copy = $state<HTMLElement | null>(null);
	let widths = $state.raw<readonly number[]>([]);
	const measured = $derived(entries.slice(0, MEASURED));
	function measure(): void {
		widths = copy ? Array.from(copy.children, (child) => child.getBoundingClientRect().width) : [];
	}
	$effect(() => {
		void measured;
		measure();
	});

	/** How many stand before the count of the rest; all of them until their widths are read. */
	const listed = $derived.by(() => {
		if (room <= 0 || widths.length !== measured.length + 1) return measured.length;
		return wholeLines(widths.slice(0, -1), {
			room,
			more: widths.at(-1) ?? 0,
			gap: GAP,
			lines: LINES,
			past: entries.length > measured.length,
		});
	});
	const rest = $derived(entries.slice(listed));
	const inRest = $derived(rest.reduce((n, { count }) => n + count, 0));
	const more = $derived(`${rest.length.toLocaleString()} more`);

	let open = $state(false);
	const pick = (type: string): void => onisolate(isolated === type ? null : type);
	const look =
		'focus-visible:ring-ring/50 flex items-center gap-1.5 rounded-md px-1.5 py-0.5 transition-colors outline-none focus-visible:ring-2';
	const lit = (alone: boolean) => [
		look,
		alone ? 'bg-secondary text-secondary-foreground' : 'text-foreground hover:bg-muted/60',
		{ 'text-muted-foreground': isolated !== null && !alone },
	];
</script>

{#snippet face({ name, count, color, icon }: Entry, worded: boolean)}
	<span class="flex" style:color>
		{#if icon}<TypeIcon name={icon} class="size-3.5" />{:else}<span
				class="size-2.5 rounded-full bg-current"
			></span>{/if}
	</span>
	<!-- In a narrow panel an icon says the type, and its name is the tooltip and the button's own. -->
	<span class={['max-w-32 truncate', { 'hidden @2xl:inline': icon && !worded }]}>{name}</span>
	<span class="text-muted-foreground font-mono">{count.toLocaleString()}</span>
{/snippet}

{#snippet entry(of: Entry, worded: boolean)}
	{@const alone = isolated === of.type}
	<button
		type="button"
		class={lit(alone)}
		aria-pressed={alone}
		aria-label="Show only {of.name}, {of.count.toLocaleString()}"
		title={alone ? 'Show every type' : `Show only ${of.name}`}
		onclick={() => pick(of.type)}
	>
		{@render face(of, worded)}
	</button>
{/snippet}

<!-- Clear of the zoom controls in the other corner; what is measured is its room, less the box's padding and border. -->
<div class="pointer-events-none absolute right-50 bottom-2 left-2 z-10">
	<div {@attach observeSize((width) => (room = width - 10))}></div>
	<div
		class="border-border bg-card/90 pointer-events-auto flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-lg border p-1 text-xs shadow-sm backdrop-blur"
		role="group"
		aria-label="Types shown"
		data-over-canvas
	>
		{#each entries.slice(0, listed) as of (of.type)}{@render entry(of, false)}{/each}
		{#if rest.length > 0}
			<Popover.Root bind:open>
				<Popover.Trigger
					class={lit(rest.some(({ type }) => type === isolated))}
					aria-label="{more} types, {inRest.toLocaleString()}"
				>
					{more} <span class="text-muted-foreground font-mono">{inRest.toLocaleString()}</span>
				</Popover.Trigger>
				<Popover.Content
					class="flex max-h-72 w-56 flex-col gap-0.5 overflow-y-auto p-1 text-xs"
					align="start"
					aria-label="The other types"
				>
					{#each rest as of (of.type)}{@render entry(of, true)}{/each}
				</Popover.Content>
			</Popover.Root>
		{/if}
	</div>
	<!-- The entries on one line and the count at its widest, never seen, read for their widths. -->
	<div
		class="invisible absolute bottom-0 left-0 h-0 overflow-hidden"
		style:width="0"
		aria-hidden="true"
	>
		<div
			bind:this={copy}
			class="flex w-max text-xs whitespace-nowrap"
			{@attach observeSize(measure)}
		>
			{#each measured as of (of.type)}
				<span class="flex shrink-0 items-center gap-1.5 px-1.5">{@render face(of, false)}</span>
			{/each}
			<span class="flex shrink-0 items-center gap-1.5 px-1.5"
				>{entries.length} more
				<span class="font-mono"
					>{entries.reduce((n, { count }) => n + count, 0).toLocaleString()}</span
				></span
			>
		</div>
	</div>
</div>
