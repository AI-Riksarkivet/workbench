<script lang="ts">
	/**
	 * The rows of a maximized view's selection (a Tree's topic, a Graph's entities): what `explore` lists, the same the
	 * Results panel lists when the view is docked, listed and playable
	 * in place, as the page the maximized view stands in for listed them, until other rows are listed. One opened or closed
	 * here is opened or closed in that page's inspector too, for when the view is docked again.
	 */
	import { ArrowLeft, ChevronLeft, ChevronRight, X } from '@lucide/svelte';
	import type { Hit } from '@workbench/explorer-api';
	import HitList from '#lib/explore/components/hit-list.svelte';
	import PlayerPane from '#lib/explore/components/player-pane.svelte';
	import { Button } from '@ui-kit/core/button';
	import { meeting, range, rangeOfMore } from '#lib/dock/panel-footer.ts';
	import { explore, PER_PAGE } from '#lib/explore/explore.svelte.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';

	let {
		title,
		empty,
		onClose,
	}: {
		/** What the rows are of, the panel's heading. */
		title: string;
		/** What an empty answer says. */
		empty: string;
		onClose: () => void;
	} = $props();
	const id = $props.id();

	/** The rows the list shows, each built once from the answer's columns. */
	const hits = $derived(explore.listed.objects());
	/** The page of rows browsed by filters alone, where that is what is listed. */
	const browsed = $derived(explore.pagingRows ? explore.rows() : null);
	const loading = $derived(browsed ? browsed.loading : explore.loadingHits);
	const failure = $derived(browsed ? (browsed.error ?? null) : explore.failure);
	const found = $derived.by(() => {
		const { mapSelection } = explore;
		if (mapSelection !== null && mapSelection.points < mapSelection.found)
			return meeting(mapSelection);
		if (!browsed)
			return `${hits.length.toLocaleString()}${explore.allLoaded ? '' : '+'} ${hits.length === 1 ? 'row' : 'rows'}`;
		const at = (explore.docsPage - 1) * PER_PAGE;
		const [from, to] = [hits.length > 0 ? at + 1 : 0, at + hits.length];
		return browsed.current?.counted === false
			? rangeOfMore(from, to, 'rows')
			: range(from, to, browsed.current?.total ?? 0, 'rows');
	});
	const more = $derived(
		browsed?.current ? explore.docsPage * PER_PAGE < browsed.current.total : false,
	);
	const active = $derived(explore.openHere);
	/** Why not every row of the selection was looked for. */
	const cut = $derived(explore.mapSelection?.cut ?? null);
</script>

<section class="bg-card flex h-full min-h-0 flex-col" aria-labelledby="rows-{id}">
	<header class="flex h-11 shrink-0 items-center gap-2 px-3">
		{#if active}
			<button
				type="button"
				onclick={() => (explore.active = null)}
				aria-label="Back to the rows"
				class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/50 rounded-md p-1 transition-colors outline-none focus-visible:ring-3"
			>
				<ArrowLeft class="size-4" />
			</button>
		{/if}
		<h2 id="rows-{id}" class="text-foreground min-w-0 truncate text-sm font-medium" {title}>
			{title}
		</h2>
		{#if !loading && !failure}
			<span class="text-muted-foreground shrink-0 text-xs" title={cut?.detail}>
				· {found}{cut === null ? '' : ', some may be missing'}
			</span>
		{/if}
		<span class="flex-1"></span>
		{#if !active && (more || (browsed && explore.docsPage > 1))}
			<nav class="flex shrink-0 items-center" aria-label="Pages of the rows">
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Previous page"
					disabled={explore.docsPage === 1}
					onclick={() => (explore.docsPage -= 1)}><ChevronLeft /></Button
				>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Next page"
					disabled={!more}
					onclick={() => (explore.docsPage += 1)}><ChevronRight /></Button
				>
			</nav>
		{/if}
		<button
			type="button"
			onclick={onClose}
			aria-label="Close the rows"
			class="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/50 shrink-0 rounded-md p-1 transition-colors outline-none focus-visible:ring-3"
		>
			<X class="size-4" />
		</button>
	</header>

	<div class="cut-lines min-h-0 flex-1 overflow-y-auto">
		{#if active}
			<PlayerPane hit={active} />
		{:else if failure && !loading}
			<div class="flex justify-center">
				<ReadFailure
					what="The rows could not be loaded."
					error={failure}
					onretry={() => void explore.refresh()}
				/>
			</div>
		{:else}
			<HitList
				{hits}
				{active}
				onselect={(hit) => explore.openItem(hit)}
				emptyMessage={loading ? 'Reading the rows…' : empty}
			/>
		{/if}
	</div>
</section>
