<script lang="ts">
	/**
	 * The card beside a hovered point: its item's picture where the dataset has one, what it is called and says, and
	 * the group it lies in, in the group's colour.
	 *
	 * The cluster and the declared channels' values come at once from the point arrays; the title, the text and the
	 * picture are read by the point's stable row id once the pointer has rested on it (~150 ms), and the texts are kept
	 * in a small LRU keyed by point index. The picture is the point's own item's, through the signed media links the
	 * map's pictures use (`atlas-thumbs.ts`).
	 */
	import type { AtlasPoints } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { atlasRows } from '#lib/api/atlas.api.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { observeSize } from '#lib/element-size.ts';
	import { itemName } from '#lib/item-name.ts';
	import { channelLabel } from './atlas-legend.ts';
	import type { GroupName } from './atlas-names.ts';
	import { pointItem, type ThumbSource } from './atlas-thumbs.ts';

	let {
		pts,
		index,
		standsFor = 1,
		x,
		y,
		within,
		source,
		names,
		rgb,
	}: {
		pts: AtlasPoints;
		/** Hovered point index, or null when nothing is hovered. */
		index: number | null;
		/** How many points the hovered picture stands for (1 for a dot). */
		standsFor?: number;
		/** Where the pointer is, CSS px from the map's top left. */
		x: number;
		y: number;
		/** The map's own size: the card stays inside it. */
		within: { width: number; height: number };
		/** What the dataset's points are pictured by, if anything. */
		source: ThumbSource;
		/** What each cluster is called. */
		names: ReadonlyMap<number, GroupName>;
		/** The point's own colour, as bytes. */
		rgb: readonly [number, number, number] | null;
	} = $props();

	const view = activeView();
	const WIDTH = 256;
	/** The card's distance from the pointer. */
	const OFF = 18;
	const SETTLE_MS = 150;

	const cluster = $derived.by((): string | null => {
		const id = index === null ? undefined : pts.cluster?.[index];
		if (id === undefined) return null;
		if (id < 0) return 'Unclustered';
		const { text, number } = names.get(id) ?? { text: `#${id}`, number: null };
		return text.startsWith('#') ? `Cluster ${text}` : number ? `${text} ${number}` : text;
	});

	/** Each declared colour channel's value at the hovered point, the empty ones left out. */
	const channels = $derived.by((): { name: string; value: string }[] => {
		const i = index;
		if (i === null) return [];
		return Object.entries(pts.channels).flatMap(([name, { codes, labels }]) => {
			const value = labels[codes[i] ?? -1] ?? '';
			return value === '' ? [] : [{ name: channelLabel(name), value }];
		});
	});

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
		const item = pointItem(source, pts, i, view);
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

	// The title is often one of the channels (a volume's name): it is said once, as the title.
	const others = $derived(
		channels.filter(
			({ value }) => !(cluster ?? '').startsWith(value) && !(said?.title ?? '').startsWith(value),
		),
	);

	let height = $state(0);
	const left = $derived(
		x + OFF + WIDTH + 8 <= within.width ? x + OFF : Math.max(8, x - OFF - WIDTH),
	);
	const top = $derived(Math.max(8, Math.min(y - height / 2, within.height - height - 8)));
</script>

{#if index !== null}
	<div
		data-testid="atlas-card"
		class="border-border bg-popover text-popover-foreground pointer-events-none absolute z-20 flex flex-col overflow-hidden rounded-lg border text-xs shadow-md"
		style:width="{WIDTH}px"
		style:left="{left}px"
		style:top="{top}px"
		{@attach observeSize((_, h) => (height = h))}
	>
		{#if pictured}
			<div class="bg-muted h-32 w-full">
				{#if picture !== null && picture.of === index}
					<img src={picture.url} alt="" class="size-full object-cover object-top" />
				{/if}
			</div>
		{/if}
		<div class="flex flex-col gap-1.5 p-2.5">
			<p class="truncate text-sm">
				{#if said}{said.title || 'Untitled'}{:else}<span class="text-muted-foreground"
						>Reading…</span
					>{/if}
			</p>
			{#if said?.body || said?.caption}
				<p class="text-muted-foreground line-clamp-2">{said.body || said.caption}</p>
			{/if}
			{#if cluster !== null}
				<p class="flex items-center gap-1.5">
					{#if rgb}
						<span
							class="size-2 shrink-0 rounded-full"
							style:background="rgb({rgb[0]}
							{rgb[1]}
							{rgb[2]})"
						></span>
					{/if}
					<span class="truncate">{cluster}</span>
				</p>
			{/if}
			{#each others as { name, value } (name)}
				<p class="flex gap-1.5">
					<span class="text-muted-foreground shrink-0">{name}</span>
					<span class="truncate">{value}</span>
				</p>
			{/each}
			{#if standsFor > 1}
				<p class="text-muted-foreground">
					This picture stands for {standsFor.toLocaleString()} points; zoom in to separate them.
				</p>
			{/if}
		</div>
	</div>
{/if}
