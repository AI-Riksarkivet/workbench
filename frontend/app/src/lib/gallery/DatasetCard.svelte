<script lang="ts">
	// One dataset of the gallery, as a card with its cover or as a line of the list: what it is called and its id, how much
	// it holds, and what it can show. The whole of it is one link to its page, whose name says everything the card shows
	// in words, what is wrong included; the mark that opens what is wrong stands beside the link, not in it.
	import { Ban, Film, Image as ImageIcon, AudioLines, Table2, TextInitial } from '@lucide/svelte';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import type { DatasetSummary } from '#lib/api/datasets.api.ts';
	import type { IconComponent } from '#lib/shell/nav-config.ts';
	import DatasetCover from './DatasetCover.svelte';
	import DatasetNotes from './DatasetNotes.svelte';
	import { readableName } from '#lib/dataset-label.ts';
	import { kindOf, rowsOf, type Facts, type Kind } from './gallery.ts';
	import { viewsOf } from './views.ts';

	let {
		dataset,
		facts,
		unopenable,
		href,
		view,
	}: {
		dataset: DatasetSummary;
		/** What opening it read; null until it is read, and where it cannot be. */
		facts: Facts | null;
		/** Why it cannot be opened, once that is known. */
		unopenable: string | null;
		href: string;
		view: 'gallery' | 'list';
	} = $props();

	const KIND: Record<Kind, { name: string; icon: IconComponent }> = {
		image: { name: 'Pictures', icon: ImageIcon },
		video: { name: 'Film', icon: Film },
		audio: { name: 'Sound', icon: AudioLines },
		text: { name: 'Text', icon: TextInitial },
		table: { name: 'Table', icon: Table2 },
	};

	const name = $derived(readableName(dataset.id, dataset.tables));
	const kind = $derived(facts ? KIND[kindOf(facts)] : null);
	const views = $derived(facts ? viewsOf(facts) : []);
	const wrong = $derived(
		facts !== null && (facts.problem !== null || Object.keys(facts.unreadable).length > 0),
	);
	const counted = (n: number, noun: string): string =>
		`${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
	const tables = $derived(
		counted(facts ? Object.keys(facts.tables).length : dataset.tables.length, 'table'),
	);
</script>

{#snippet amounts()}
	{#if facts}
		<span class="sr-only">{kind?.name} · </span>{tables} · {counted(rowsOf(facts), 'row')}
		{#if facts.problem}<span class="sr-only"> · shown as a table: {facts.problem}</span>{/if}
		{#each Object.entries(facts.unreadable) as [table, reason] (table)}
			<span class="sr-only"> · {table} could not be opened: {reason}</span>
		{/each}
	{:else if unopenable !== null}
		{tables} ·
		<span title={unopenable}>could not be opened<span class="sr-only">: {unopenable}</span></span>
	{:else}
		<span class="sr-only" role="status">{tables} · reading</span>
		<Skeleton class="h-3 w-28" />
	{/if}
{/snippet}

{#snippet shows()}
	{#each views as { key, name: shown, icon: Icon } (key)}
		<Tooltip.Root>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					<!-- In the card's link, so a press on it opens the dataset; no stop of its own for the keyboard, since the
					     link's name says each. -->
					<span {...props} tabindex="-1" role="img" aria-label={shown} class="hover:text-foreground"
						><Icon class="size-3.5" aria-hidden="true" /></span
					>
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content>{shown}</Tooltip.Content>
		</Tooltip.Root>
	{/each}
{/snippet}

<!-- `href` is the route id resolved by the page, with the reader's ?project= after it, which the rule cannot see. -->
<!-- eslint-disable svelte/no-navigation-without-resolve -->
<!-- A dataset known not to open is not preloaded on hover: its page's read is refused, and only following the link asks
     it. -->
<li class="group relative min-w-0">
	{#if view === 'gallery'}
		<a
			{href}
			data-sveltekit-preload-data={unopenable !== null ? 'off' : undefined}
			class="bg-card hover:bg-accent focus-visible:ring-ring flex h-full flex-col transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
		>
			{#if facts}
				<DatasetCover dataset={dataset.id} {facts} />
			{:else if unopenable !== null}
				<div class="bg-muted text-muted-foreground flex h-36 items-center justify-center">
					<Ban class="size-6 opacity-60" aria-hidden="true" />
				</div>
			{:else}
				<Skeleton class="h-36" />
			{/if}
			<span class="flex min-w-0 flex-col gap-0.5 px-3 pt-2.5 pb-3">
				<!-- Room at the right for the mark of what is wrong, which stands beside the name: over the cover it hid what
				     the cover says. -->
				<span class={['truncate text-base', facts && wrong && 'pr-8']}>{name}</span>
				<span class="text-muted-foreground truncate font-mono text-xs" title={dataset.id}
					>{dataset.id}</span
				>
				<span
					class="text-muted-foreground mt-2 flex h-4 items-center justify-between gap-3 text-xs"
				>
					<span class="truncate">{@render amounts()}</span>
					<span class="flex shrink-0 items-center gap-2">{@render shows()}</span>
				</span>
			</span>
		</a>
		{#if facts && wrong}
			<DatasetNotes
				id={dataset.id}
				{name}
				{href}
				{facts}
				class="hover:bg-accent absolute top-[9.5rem] right-2"
			/>
		{/if}
	{:else}
		{@const Icon = unopenable !== null ? Ban : (kind?.icon ?? Table2)}
		<a
			{href}
			data-sveltekit-preload-data={unopenable !== null ? 'off' : undefined}
			class="hover:bg-accent focus-visible:ring-ring grid h-11 grid-cols-[1rem_minmax(0,1fr)_minmax(0,1.4fr)_13rem_7rem_1.5rem] items-center gap-4 px-3 text-sm transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 focus-visible:ring-inset"
		>
			<Icon class="text-muted-foreground size-4" aria-hidden="true" />
			<span class="truncate">{name}</span>
			<span class="text-muted-foreground truncate font-mono text-xs" title={dataset.id}
				>{dataset.id}</span
			>
			<span class="text-muted-foreground truncate text-xs">{@render amounts()}</span>
			<span class="text-muted-foreground flex items-center gap-2">{@render shows()}</span>
		</a>
		{#if facts && wrong}
			<DatasetNotes
				id={dataset.id}
				{name}
				{href}
				{facts}
				class="absolute top-1/2 right-3 -translate-y-1/2"
			/>
		{/if}
	{/if}
</li>
<!-- eslint-enable svelte/no-navigation-without-resolve -->
