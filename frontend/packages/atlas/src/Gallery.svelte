<script lang="ts">
	/**
	 * The points selected as tiles: each one's picture, where it has one, and its name, walked with the arrow keys or the
	 * pointer and pressed to open. Only the tiles in view are drawn, and only their pictures asked for, so a selection of a
	 * hundred thousand costs what a screen of it does.
	 */
	import { observeSize } from '@ui-kit/core/element-size';
	import type { AtlasState } from './atlas-state.svelte.ts';
	import type { MapPoint } from './AtlasMap.svelte';
	import type { Picture } from './atlas-thumb-loader.ts';
	import { layoutOf, Links, moved, shownOf, TILE } from './gallery.ts';
	import { keyOf, type Identity } from './points.ts';

	let {
		atlas,
		name = keyOf,
		pictures = null,
		active = null,
		onpress,
	}: {
		/** The map's state, whose selection this is of. */
		atlas: AtlasState;
		/** What a point is called. */
		name?: (identity: Identity) => string;
		/** A point's picture, as the map's own `pictures`; null shows names alone. */
		pictures?: ((identity: Identity) => Picture | null) | null;
		/** The point open, by its key. */
		active?: string | null;
		/** Told the point pressed. */
		onpress?: (point: MapPoint) => void;
	} = $props();

	const uid = $props.id();
	/** What was picked of a map drawn from its sample is told by its names, wherever its view is now; of any other, by its
	 *  place among the points. */
	const named = $derived(atlas.picked?.identities ?? null);
	const items = $derived<readonly (Identity | number)[]>(named ?? [...atlas.selectedIds]);
	const tileHeight = $derived(pictures === null ? 32 : 112);

	let width = $state(0);
	let height = $state(0);
	let top = $state(0);
	const layout = $derived(layoutOf(items.length, width, tileHeight));
	const shown = $derived(shownOf(layout, top, height));

	let box: HTMLDivElement | undefined = $state();
	/** Where the keyboard is; another selection starts at its first. */
	let at = $derived((void items, 0));

	const tiles = $derived.by(() => {
		const points = atlas.points;
		if (points === null || width === 0) return [];
		const made: { place: number; key: string; name: string; point: MapPoint }[] = [];
		for (let place = shown[0]; place < shown[1]; place++) {
			const item = items[place]!;
			const identity = typeof item === 'number' ? points.identity(item) : item;
			if (identity === null) continue;
			const key = keyOf(identity);
			const rowid = typeof item === 'number' ? points.rowid?.[item] : atlas.picked?.rowids?.[place];
			made.push({
				place,
				key,
				name: name(identity),
				point: { key, identity, rowid: rowid ?? null },
			});
		}
		return made;
	});

	const links = new Links();
	$effect(() => links.keep(tiles.map(({ point }) => pictures?.(point.identity)?.key)));

	function keydown(event: KeyboardEvent): void {
		if (event.key === 'Enter' || event.key === ' ') {
			const tile = tiles.find(({ place }) => place === at);
			if (tile) onpress?.(tile.point);
			event.preventDefault();
			return;
		}
		const next = moved(event.key, at, layout, height);
		if (next === null || !box) return;
		event.preventDefault();
		at = next;
		const row = Math.floor(next / layout.across) * layout.row;
		if (row < box.scrollTop) box.scrollTop = row;
		else if (row + layout.row + TILE.gap > box.scrollTop + height)
			box.scrollTop = row + layout.row + TILE.gap - height;
		top = box.scrollTop;
	}
</script>

<div class="flex h-full flex-col">
	<div
		bind:this={box}
		class="focus-visible:ring-ring min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset"
		role="listbox"
		tabindex="0"
		aria-label="Items selected"
		aria-activedescendant={tiles.some(({ place }) => place === at) ? `${uid}-${at}` : undefined}
		onkeydown={keydown}
		onscroll={(e) => (top = e.currentTarget.scrollTop)}
		{@attach observeSize((w, h) => {
			width = w;
			height = h;
		})}
		data-atlas-gallery
	>
		<div class="relative" style:height="{layout.height}px">
			{#each tiles as tile (tile.place)}
				{@const wide = (width - TILE.gap) / layout.across}
				{@const picture = pictures?.(tile.point.identity) ?? null}
				<!-- svelte-ignore a11y_click_events_have_key_events (the listbox takes the keys) -->
				<div
					id="{uid}-{tile.place}"
					role="option"
					tabindex="-1"
					aria-selected={tile.key === active}
					aria-setsize={layout.count}
					aria-posinset={tile.place + 1}
					title={tile.name}
					class={[
						'hover:bg-accent absolute flex cursor-pointer flex-col overflow-hidden rounded-lg text-xs',
						tile.key === active && 'bg-accent ring-primary ring-2',
						tile.place === at && 'in-focus-visible:ring-ring in-focus-visible:ring-2',
					]}
					style:left="{TILE.gap + (tile.place % layout.across) * wide}px"
					style:top="{TILE.gap + Math.floor(tile.place / layout.across) * layout.row}px"
					style:width="{wide - TILE.gap}px"
					style:height="{tileHeight}px"
					onclick={() => {
						at = tile.place;
						onpress?.(tile.point);
					}}
				>
					{#if pictures !== null}
						<span class="bg-muted min-h-0 flex-1 overflow-hidden rounded-lg">
							{#if picture !== null}
								{#await links.of(picture) then link}
									{#if link.url !== null}
										<img src={link.url} alt="" class="size-full object-cover" decoding="async" />
									{/if}
								{/await}
							{/if}
						</span>
					{/if}
					<span class="shrink-0 truncate px-2 py-1.5 leading-5">{tile.name}</span>
				</div>
			{/each}
		</div>
	</div>
	{#if layout.count < items.length}
		<p class="text-muted-foreground shrink-0 px-2 py-1.5 text-xs">
			The first {layout.count.toLocaleString()} of {items.length.toLocaleString()} are listed.
		</p>
	{/if}
</div>
