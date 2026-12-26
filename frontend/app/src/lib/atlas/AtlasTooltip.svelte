<script lang="ts">
	/**
	 * The card beside a hovered point: its item's picture where the dataset has one, what it is called and says, and
	 * the group it lies in, in the group's colour.
	 *
	 * The cluster and the declared channels' values come at once from the point arrays; the title, the text and the
	 * picture are read by the point's stable row id once the pointer has rested on it (~150 ms), and the texts are kept
	 * in a small LRU keyed by point index. The picture is the point's own item's, through the signed media links the
	 * map's pictures use (`pictures.ts`).
	 */
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { PointCard, type Hovered } from '@workbench/atlas';
	import { atlasRows } from '#lib/api/atlas.api.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { itemName } from '#lib/item-name.ts';
	import { pointItem, type ThumbSource } from './pictures.ts';

	let {
		hovered,
		source,
	}: {
		hovered: Hovered;
		/** What the dataset's points are pictured by, if anything. */
		source: ThumbSource;
	} = $props();

	const pts = $derived(hovered.points);
	const index = $derived(hovered.index);
	const view = activeView();
	const SETTLE_MS = 150;

	// ── the item's own words and picture, read once the pointer rests ─────────
	const KEPT = 200;
	type Said = { of: number; title: string; body: string; caption: string };
	const kept = new Map<number, Said>();
	let read = $state.raw<Said | null>(null);
	let picture = $state.raw<{ of: number; url: string } | null>(null);
	const said = $derived(read !== null && read.of === index ? read : null);
	/** Whether this dataset's points have pictures: the card keeps the picture's room, so it does not grow under the eye. */
	const pictured = $derived(source.role !== null);

	function keep(entry: Said): void {
		kept.delete(entry.of);
		kept.set(entry.of, entry);
		const oldest = kept.keys().next().value;
		if (kept.size > KEPT && oldest !== undefined) kept.delete(oldest);
	}

	async function readWords(i: number): Promise<void> {
		const rowid = pts.rowid?.[i];
		if (rowid === undefined) return;
		const rows = await atlasRows([rowid]);
		if (rows.length === 0) return;
		const hit = rows.row(0);
		const entry = {
			of: i,
			title: itemName(view, hit),
			body: view.body(hit).slice(0, 240),
			caption: (view.caption(hit) ?? '').slice(0, 200),
		};
		keep(entry);
		if (index === i) read = entry;
	}

	async function readPicture(i: number): Promise<void> {
		const identity = pts.identity(i);
		const item = identity && pointItem(source, identity, view);
		if (item === null) return;
		const link = await mediaLinks.resolve(view.id, item);
		if (index === i && link.url) picture = { of: i, url: link.url };
	}

	$effect(() => {
		const i = index;
		if (i === null) return;
		const held = kept.get(i);
		if (held) read = held;
		// A read that fails leaves the card with what the point itself carries.
		const timer = setTimeout(() => {
			if (!held) readWords(i).catch(() => {});
			readPicture(i).catch(() => {});
		}, SETTLE_MS);
		return () => clearTimeout(timer);
	});
</script>

{#snippet picturePart()}
	<div class="bg-muted h-32 w-full">
		{#if picture !== null && picture.of === index}
			<img src={picture.url} alt="" class="size-full object-cover object-top" />
		{/if}
	</div>
{/snippet}

<PointCard {hovered} title={said?.title ?? ''} picture={pictured ? picturePart : undefined}>
	{#snippet words()}
		<p class="truncate text-sm">
			{#if said}{said.title || 'Untitled'}{:else}<span class="text-muted-foreground">Reading…</span
				>{/if}
		</p>
		{#if said?.body || said?.caption}
			<p class="text-muted-foreground line-clamp-2">{said.body || said.caption}</p>
		{/if}
	{/snippet}
</PointCard>
