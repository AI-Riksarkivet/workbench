<script lang="ts">
	// A dataset's cover: what it is, seen rather than read. A few of its documents' own thumbnails where it declares them
	// (the first of its documents, asked once the card nears the window, a few datasets at a time, signed in one batch and
	// loaded by the browser); a plain table's tables, each a bar as long as its rows, from the facts the card already
	// holds; otherwise the drawn mark of its kind. A picture that cannot be read leaves the mark, never a hole.
	import { SvelteSet } from 'svelte/reactivity';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { coverDocuments } from '#lib/api/datasets.api.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { onceNear } from '#lib/in-view.ts';
	import KindMark from './KindMark.svelte';
	import { kindOf, type Facts } from './gallery.ts';

	let { dataset, facts }: { dataset: string; facts: Facts } = $props();

	let near = $state(false);
	const broken = new SvelteSet<string>();
	const kind = $derived(kindOf(facts));
	const by = $derived(facts.shown?.pictures_by ?? null);
	const read = $derived(near && by !== null ? coverDocuments({ dataset, by }) : null);
	/** The documents whose thumbnail may still be shown, each with its link once it is signed. */
	const pictures = $derived(
		(read?.current ?? [])
			.map((doc_id) => ({
				doc_id,
				link: mediaLinks.link(dataset, { role: 'thumbnail', doc_id }),
			}))
			.filter(({ doc_id, link }) => !broken.has(doc_id) && link?.url !== null),
	);
	const waiting = $derived(by !== null && read?.current === undefined && !read?.error);

	const TABLES_SHOWN = 4;
	const tables = $derived(
		Object.entries(facts.tables)
			.map(([name, t]) => ({ name, rows: t.row_count }))
			.sort((a, b) => b.rows - a.rows),
	);
	const most = $derived(Math.max(1, ...tables.map((t) => t.rows)));
	/** A bar's length: its rows' share of the largest table's, so twice the rows is twice the bar; any row shows. */
	const length = (rows: number): number => (rows / most) * 100;
</script>

<div
	class="bg-muted relative flex h-36 w-full items-center justify-center overflow-hidden"
	data-testid="cover"
	data-kind={kind}
	{@attach onceNear(() => (near = true))}
>
	{#if waiting}
		<Skeleton class="bg-accent size-full" />
	{:else if pictures.length > 0}
		<div class="flex size-full gap-0.5">
			{#each pictures as { doc_id, link } (doc_id)}
				<div class="bg-accent h-full min-w-0 flex-1 overflow-hidden">
					{#if link?.url}
						<img
							src={link.url}
							alt=""
							loading="lazy"
							decoding="async"
							class="animate-in fade-in-0 size-full object-cover object-top transition-transform duration-(--duration-slow) ease-(--ease-ui-out) group-hover:scale-[1.03] motion-reduce:transform-none"
							onerror={() => broken.add(doc_id)}
						/>
					{/if}
				</div>
			{/each}
		</div>
	{:else if kind === 'table'}
		<ul class="flex w-full flex-col gap-2 px-4" aria-hidden="true">
			{#each tables.slice(0, TABLES_SHOWN) as table (table.name)}
				<li class="flex flex-col gap-1">
					<span class="text-muted-foreground flex justify-between gap-2 text-xs leading-none">
						<span class="truncate font-mono">{table.name}</span>
						<span class="shrink-0 tabular-nums">{table.rows.toLocaleString()}</span>
					</span>
					<span class="bg-accent block h-1">
						<span
							class={['bg-block-2 block h-full', table.rows > 0 && 'min-w-0.5']}
							style:width="{length(table.rows)}%"
						></span>
					</span>
				</li>
			{/each}
		</ul>
	{:else}
		<KindMark {kind} />
	{/if}
</div>
