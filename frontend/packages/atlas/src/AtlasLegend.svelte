<script lang="ts">
	/**
	 * AtlasLegend — presentational legend / distribution panel for AtlasMap.
	 *
	 * One row a cluster, or a category of the channel the points are coloured by: its colour, its name and how many
	 * points it has over a quiet bar of that size, the largest first. A press goes to where its points lie; under the
	 * pointer or the focus it also offers to select them and to hide them. Past {@link FILTER_FROM} rows a box finds one by
	 * its name, and the list fades at an edge there is more past. Pure props-in / callbacks-out: it does NO data
	 * computation and never touches the map's state directly — AtlasMap computes the rows (via ./atlas-legend)
	 * and threads the click/toggle handlers through, so the component stays dumb + testable.
	 */
	import { Eye, EyeOff, SquareDashedMousePointer } from '@lucide/svelte';
	import { Button } from '@ui-kit/core';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { SearchInput } from '@ui-kit/core/search-input';
	import { observeSize } from '@ui-kit/core/element-size';
	import { ATLAS_PALETTE } from './atlas-colors.ts';
	import type { ClusterLegendRow, CategoryLegendRow } from './atlas-legend.ts';
	import { saidOf, type GroupName } from './atlas-names.ts';
	import type { ColorBy } from './atlas-state.svelte.ts';

	let {
		waiting,
		legendMode,
		clusterRows,
		clusterNames,
		categoryRows,
		clusterStats,
		categoryTitle,
		categoryTotal,
		legendFiltered,
		noneCalled,
		regions,
		hidden,
		isDark,
		onGo,
		onPickCluster,
		onPickCategory,
		onToggleHidden,
		onShowAll,
	}: {
		/** The groups' colours are not told yet: the rows' places are held for them. */
		waiting: boolean;
		legendMode: ColorBy;
		clusterRows: ClusterLegendRow[];
		/** What each cluster is called (`atlas-names.ts`); its number where it is missing. */
		clusterNames?: ReadonlyMap<number, GroupName>;
		categoryRows: CategoryLegendRow[];
		clusterStats: { total: number; noise: number };
		categoryTitle: string;
		categoryTotal: number;
		legendFiltered: boolean;
		/** What the points no category names are called. */
		noneCalled: string;
		/** Those of the rows' codes whose points lie together somewhere to go to; the rest are scattered. */
		regions: ReadonlyMap<number, unknown> | undefined;
		hidden: ReadonlySet<number>;
		isDark: boolean;
		onGo: (code: number) => void;
		onPickCluster: (id: number) => void | Promise<void>;
		onPickCategory: (code: number) => void | Promise<void>;
		onToggleHidden: (code: number) => void;
		onShowAll: () => void;
	} = $props();

	/** The rows from which a legend is looked through by name. */
	const FILTER_FROM = 13;
	/** How many rows' places are held while the colours are not told. */
	const WAITING_ROWS = 6;

	interface Entry extends GroupName {
		code: number;
		color: string;
		count: number;
		/** Its count as a share of the largest one's. */
		frac: number;
		/** Said fainter: the points no category names, or the clustering's noise. */
		faint: boolean;
		/** What its buttons are called. */
		go: string;
		select: string;
		hide: string;
		pick: () => void;
	}

	const points = (count: number): string =>
		`${count.toLocaleString()} ${count === 1 ? 'point' : 'points'}`;

	// The points lit may all be of no cluster: they are counted still.
	const clusters = $derived(
		legendMode === 'cluster' && (clusterRows.length > 0 || clusterStats.noise > 0),
	);
	const entries = $derived.by((): Entry[] => {
		if (!clusters)
			return categoryRows.map((c) => {
				const text = c.empty ? noneCalled : c.label;
				return {
					...c,
					text,
					number: null,
					faint: c.empty,
					go: `Go to ${text}, ${points(c.count)}`,
					select: `Select ${text}, ${points(c.count)}`,
					hide: `Hide ${text} on the map`,
					pick: () => void onPickCategory(c.code),
				};
			});
		const rows = clusterRows.map((c): Entry => {
			const own = `#${c.id}`;
			const name = clusterNames?.get(c.id) ?? { text: own, number: null };
			const called = saidOf(name);
			return {
				...c,
				...name,
				code: c.id,
				faint: false,
				go: `Go to ${called}, ${points(c.count)}`,
				select: `Select ${called}, ${points(c.count)}`,
				hide: `Hide ${called} on the map`,
				pick: () => void onPickCluster(c.id),
			};
		});
		if (clusterStats.noise > 0)
			rows.push({
				code: -1,
				text: 'Unclustered',
				number: null,
				color: (isDark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light).noise,
				count: clusterStats.noise,
				frac: 0,
				faint: true,
				go: '',
				select: `Select the unclustered points, ${clusterStats.noise.toLocaleString()}`,
				hide: 'Hide the unclustered points on the map',
				pick: () => void onPickCluster(-1),
			});
		return rows;
	});
	/** The bars' room, one for every row so their lengths compare, and never less than the longest count over them. */
	const countWidth = $derived(
		`max(3.5rem, ${Math.max(0, ...entries.map((e) => e.count.toLocaleString().length))}ch + 0.5rem)`,
	);
	const heading = $derived(clusters ? 'Clusters' : categoryTitle);
	const title = $derived.by((): string => {
		if (clusters) return `${heading} · ${clusterStats.total.toLocaleString()}`;
		const total = categoryTotal.toLocaleString();
		const named = categoryRows.filter((row) => !row.empty).length;
		return `${heading} · ${legendFiltered ? `${named} of ${total}` : total}`;
	});

	/** What a row's tooltip says: its whole name, and where a press shows a hidden one again, that it does. */
	const titleOf = (e: Entry, goes = false): string => {
		const name = e.number ? `${e.text} ${e.number}` : e.text;
		return goes && hidden.has(e.code) ? `Show and go to ${name}` : name;
	};
	const ACT =
		'text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 shrink-0 rounded-md p-1 outline-none focus-visible:ring-2';

	let wanted = $state('');
	const filtered = $derived.by(() => {
		const words = entries.length >= FILTER_FROM ? wanted.trim().toLocaleLowerCase() : '';
		return words === ''
			? entries
			: entries.filter((e) => `${e.text} ${e.number ?? ''}`.toLocaleLowerCase().includes(words));
	});

	// Which edges the list goes on past, read off the list itself.
	let list = $state<HTMLElement | null>(null);
	let above = $state(false);
	let below = $state(false);
	function edges(): void {
		if (!list) return;
		above = list.scrollTop > 1;
		below = list.scrollTop + list.clientHeight < list.scrollHeight - 1;
	}
	$effect(() => {
		void filtered;
		edges();
	});
</script>

{#snippet row(e: Entry, isHidden: boolean)}
	<span
		class="size-2 shrink-0 rounded-full border"
		style:border-color={e.color}
		style:background={isHidden ? 'transparent' : e.color}
	></span>
	<span class="flex min-w-0 flex-1 items-baseline gap-1">
		<span
			class={[
				'truncate',
				e.faint || isHidden ? 'text-muted-foreground' : 'text-foreground',
				{ 'line-through': isHidden },
			]}>{e.text}</span
		>
		{#if e.number}<span class="text-muted-foreground shrink-0 text-xs">{e.number}</span>{/if}
	</span>
	<!-- How many, over a thin line of that share of the largest: the eye compares lengths down the column. -->
	<span
		class={[
			'relative shrink-0 py-0.5 pr-1 text-right font-mono group-focus-within:invisible group-hover:invisible',
			{ invisible: isHidden },
		]}
		style:width={countWidth}
	>
		<span
			class="bg-foreground/25 absolute right-1 bottom-0 h-0.5 rounded-full"
			style:width="calc((100% - 0.25rem) * {e.frac.toFixed(3)})"
		></span>
		<span class="text-muted-foreground relative">{e.count.toLocaleString()}</span>
	</span>
{/snippet}

{#if entries.length > 0}
	<section
		aria-label="Legend"
		data-over-canvas
		class="over-canvas absolute top-1 right-1 flex max-h-[60%] w-60 max-w-[calc(100%-0.5rem)] flex-col text-xs"
	>
		<header class="flex h-8 shrink-0 items-center gap-2 px-2.5">
			<span class="text-muted-foreground font-medium">{waiting ? heading : title}</span>
			{#if hidden.size > 0}
				<Button
					variant="ghost"
					size="xs"
					class="text-primary ml-auto"
					onclick={() => onShowAll()}
					title="Show all hidden">Show all</Button
				>
			{/if}
		</header>
		{#if waiting}
			<div class="flex flex-col gap-2 overflow-hidden px-2.5 pb-2.5" aria-hidden="true">
				{#each { length: WAITING_ROWS } as _, i (i)}<Skeleton class="h-4 shrink-0" />{/each}
			</div>
		{:else}
			{#if entries.length >= FILTER_FROM}
				<SearchInput
					size="xs"
					class="mx-2 mb-1.5 w-auto shrink-0"
					label="Find in the legend"
					placeholder="Find…"
					bind:value={wanted}
				/>
			{/if}
			<ul
				bind:this={list}
				{@attach observeSize(edges)}
				onscroll={edges}
				class={['legend min-h-0 overflow-y-auto px-1 pb-1', { above, below }]}
			>
				{#each filtered as e (e.code)}
					{@const isHidden = hidden.has(e.code)}
					<li
						class="group hover:bg-muted/60 relative flex items-center rounded-md [contain-intrinsic-block-size:auto_1.5rem] [content-visibility:auto]"
					>
						{#if regions?.has(e.code)}
							<button
								type="button"
								class="focus-visible:ring-ring/50 flex min-w-0 flex-1 items-center gap-2 rounded-sm px-1.5 py-0.5 text-left outline-none focus-visible:ring-2"
								onclick={() => onGo(e.code)}
								title={titleOf(e, true)}
								aria-label={isHidden ? e.go.replace('Go to', 'Show and go to') : e.go}
								>{@render row(e, isHidden)}</button
							>
						{:else}
							<div class="flex min-w-0 flex-1 items-center gap-2 px-1.5 py-0.5" title={titleOf(e)}>
								{@render row(e, isHidden)}
							</div>
						{/if}
						<!-- In place of the count while the row is pointed at or worked by the keyboard, so a name keeps its room. -->
						<div class="absolute right-0 flex items-center">
							<button
								type="button"
								class={[ACT, 'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100']}
								onclick={e.pick}
								title="Select its points"
								aria-label={e.select}><SquareDashedMousePointer class="size-3.5" /></button
							>
							<button
								type="button"
								class={[
									ACT,
									{
										'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100': !isHidden,
									},
								]}
								onclick={() => onToggleHidden(e.code)}
								title={isHidden ? 'Show on map' : 'Hide on map'}
								aria-label={e.hide}
								aria-pressed={isHidden}
							>
								{#if isHidden}<EyeOff class="size-3.5" />{:else}<Eye class="size-3.5" />{/if}
							</button>
						</div>
					</li>
				{:else}
					<li class="text-muted-foreground px-1.5 py-1">None is called that.</li>
				{/each}
			</ul>
		{/if}
	</section>
{/if}

<style>
	/* The list fades at each edge there is more past, and its scrollbar is always drawn, so a long legend is seen to
	   scroll. */
	.legend {
		--fade: 1.5rem;
		scrollbar-width: thin;
		scrollbar-color: var(--field-line) transparent;
	}
	.legend.below {
		mask-image: linear-gradient(to top, transparent, black var(--fade));
	}
	.legend.above {
		mask-image: linear-gradient(to bottom, transparent, black var(--fade));
	}
	.legend.above.below {
		mask-image: linear-gradient(
			to bottom,
			transparent,
			black var(--fade),
			black calc(100% - var(--fade)),
			transparent
		);
	}
</style>
