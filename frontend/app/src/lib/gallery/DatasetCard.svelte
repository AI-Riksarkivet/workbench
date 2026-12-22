<script lang="ts">
	// One dataset of the gallery, as a card with its cover or as a line of the list: what it is called and its id, how much
	// it holds, and what it can show. The whole of it is one link to its page, whose name says everything the card shows
	// in words, what is wrong included; the mark that opens what is wrong stands beside the link, not in it, as does the
	// button that asks again for a dataset whose read was not answered. That is a passing failure and is said as one, "not
	// read yet", never as the viewer's own word that a dataset cannot be opened; the card asks again by itself a few times.
	import {
		Ban,
		CircleDashed,
		Film,
		Image as ImageIcon,
		AudioLines,
		Table2,
		TextInitial,
	} from '@lucide/svelte';
	import { tick } from 'svelte';
	import { Button } from '@ui-kit/core/button';
	import { cardVariants } from '@ui-kit/core/card';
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
		apart = null,
		facts,
		unopenable,
		unread = null,
		href,
		view,
	}: {
		dataset: DatasetSummary;
		/** What tells it apart from another of its name on the page, said before the name. */
		apart?: string | null;
		/** What opening it read; null until it is read, and where it cannot be. */
		facts: Facts | null;
		/** Why it cannot be opened, in the viewer's own words. */
		unopenable: string | null;
		/** Its read failed: why, whether another ask may be answered, whether one is out, and the way to ask. */
		unread?: { why: string; passing: boolean; asking: boolean; again: () => Promise<void> } | null;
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

	/** The waits before the card asks again by itself, a service's own failure or a read cut at its deadline: a dropped
	 *  connection was already asked again by the read itself (`#lib/api/client.ts`). */
	const WAITS_MS = [3_000, 10_000, 30_000];
	let asks = 0;
	$effect(() => {
		if (!unread?.passing || unread.asking) return;
		const wait = WAITS_MS[asks];
		if (wait === undefined) return;
		const { again } = unread;
		const timer = setTimeout(() => {
			asks += 1;
			void again();
		}, wait);
		return () => clearTimeout(timer);
	});

	let link: HTMLAnchorElement | undefined = $state();
	/** Ask again on the reader's word; once it is answered the button is gone, and the focus goes to the card. */
	async function tryAgain(): Promise<void> {
		if (unread === null || unread.asking) return;
		await unread.again();
		await tick();
		if (document.activeElement === null || document.activeElement === document.body) link?.focus();
	}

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

{#snippet called()}
	{#if apart}<span class="text-muted-foreground">{`${apart} / `}</span>{/if}{name}
{/snippet}

{#snippet again(place: string)}
	{#if unread !== null}
		<div class={['absolute', place]}>
			<Button
				variant="secondary"
				size="xs"
				aria-label="{unread.asking ? 'Reading' : 'Try again'}: {apart ? `${apart} / ` : ''}{name}"
				aria-disabled={unread.asking}
				onclick={() => void tryAgain()}>{unread.asking ? 'Reading…' : 'Try again'}</Button
			>
		</div>
	{/if}
{/snippet}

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
	{:else if unread !== null}
		{tables} ·
		<span title={unread.why}>not read yet<span class="sr-only">: {unread.why}</span></span>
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
			bind:this={link}
			{href}
			data-sveltekit-preload-data={unopenable !== null ? 'off' : undefined}
			class={cardVariants({ interactive: true, class: 'flex h-full flex-col' })}
		>
			{#if facts}
				<DatasetCover dataset={dataset.id} {facts} />
			{:else if unopenable !== null}
				<div class="bg-muted text-muted-foreground flex h-36 items-center justify-center">
					<Ban class="size-6 opacity-60" aria-hidden="true" />
				</div>
			{:else if unread !== null}
				<div class="bg-muted h-36"></div>
			{:else}
				<Skeleton class="h-36 rounded-none" />
			{/if}
			<span class="flex min-w-0 flex-col gap-0.5 px-3 pt-2.5 pb-3">
				<!-- Room at the right for the mark of what is wrong, which stands beside the name: over the cover it hid what
				     the cover says. -->
				<span class={['truncate text-base font-medium', facts && wrong && 'pr-8']}
					>{@render called()}</span
				>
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
		{@render again(
			'inset-x-0 top-0 flex h-36 items-center justify-center pointer-events-none *:pointer-events-auto',
		)}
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
		{@const Icon = unopenable !== null ? Ban : (kind?.icon ?? CircleDashed)}
		<a
			bind:this={link}
			{href}
			data-sveltekit-preload-data={unopenable !== null ? 'off' : undefined}
			class="hover:bg-accent focus-visible:ring-ring grid h-11 grid-cols-[1rem_minmax(0,1fr)_minmax(0,1.4fr)_13rem_7rem_1.5rem] items-center gap-4 px-3 text-sm transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 focus-visible:ring-inset"
		>
			<Icon class="text-muted-foreground size-4" aria-hidden="true" />
			<span class="truncate">{@render called()}</span>
			<span class="text-muted-foreground truncate font-mono text-xs" title={dataset.id}
				>{dataset.id}</span
			>
			<span class="text-muted-foreground truncate text-xs">{@render amounts()}</span>
			<span class="text-muted-foreground flex items-center gap-2">{@render shows()}</span>
		</a>
		{@render again('top-1/2 right-3 -translate-y-1/2')}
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
