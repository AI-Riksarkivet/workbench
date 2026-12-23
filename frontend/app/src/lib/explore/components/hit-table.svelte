<script lang="ts">
	/**
	 * A search's hits as a table: each column's value per row, a hit's picture and, for a dataset whose media plays, its
	 * clip. Sorted and narrowed in the page alone (`../hit-table.svelte.ts`); a row opens its hit on a click, and on Enter
	 * or Space from the keyboard, each row a stop in the tab order.
	 */
	import type { Hit } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { ArrowDown, ArrowUp, Pause, Play } from '@lucide/svelte';
	import { Input } from '@ui-kit/core/input';
	import { isPlainClick } from '@ui-kit/core/utils';
	import ColumnResizer from '#lib/dock/ColumnResizer.svelte';
	import { CELL, HEAD_CELL, rowLook, TABLE } from '#lib/dock/table-look.ts';
	import { fieldColumnKey, hitColumns, type TableColumn } from '#lib/explore/columns.ts';
	import RowPreview from '#lib/explore/components/row-preview.svelte';
	import { audioPreview } from '#lib/explore/audio-preview.svelte.ts';
	import { HitTableView, holdsValue } from '#lib/explore/hit-table.svelte.ts';
	import { fmtTime, hitKey, makeHighlighter, pastTitle, queryTerms } from '#lib/explore/utils.ts';

	/** A table drawn on its own keeps its own order, its filter fields shown. */
	function ownTable(): HitTableView {
		const own = new HitTableView();
		own.filtering = true;
		return own;
	}

	let {
		hits,
		active,
		onselect,
		visible,
		query = '',
		widths = {},
		wrap = false,
		onwidthchange,
		table = ownTable(),
	}: {
		hits: Hit[];
		active: Hit | null;
		onselect?: (h: Hit) => void;
		visible: string[];
		query?: string;
		/** The widths the reader dragged, by column key; a column with none is as wide as it needs. */
		widths?: Record<string, number>;
		/** Wrap the columns of free text (the body, the caption, the title) instead of cutting them. */
		wrap?: boolean;
		/** A drag of a column's edge ended, or gave the width back (null). */
		onwidthchange?: (key: string, width: number | null) => void;
		/** The order and the filters, where the panel reads what is listed too. */
		table?: HitTableView;
	} = $props();

	const view = activeView();
	const all = $derived(hitColumns(view));
	// A dataset whose media does not play (still images) has no clip to preview.
	const cols = $derived(
		all.filter((c) => visible.includes(c.key) && (c.key !== 'play' || view.isPlayable)),
	);
	const highlight = $derived(makeHighlighter(queryTerms(query)));
	const activeKey = $derived(active ? hitKey(active) : null);
	const listed = $derived(table.listed(hits, cols, all));

	/** The columns "Wrap text" applies to, from what the dataset declares. */
	const wrapKeys = $derived(
		new Set([
			...(view.bodyField ? ['text'] : []),
			...(view.captionField ? ['caption'] : []),
			...view.descriptor.declared.display.title.map(fieldColumnKey),
		]),
	);

	/** Whether the item's title stands in the table, which a caption that begins with it need not say again. */
	const titled = $derived(
		view.titleFields.length > 0 &&
			view.titleFields.every((field) => cols.some((c) => c.key === fieldColumnKey(field))),
	);
	/** What a cell says; its tooltip, its sort and its filter are of the whole value. */
	function said(column: TableColumn, hit: Hit): string {
		const whole = column.render(hit);
		return titled && column.key === 'caption' ? pastTitle(whole, view.title(hit)) || whole : whole;
	}

	/** The column being dragged and its width so far, ahead of what is kept. */
	let drag = $state.raw<{ key: string; width: number } | null>(null);
	const widthOf = (key: string): number | undefined =>
		drag?.key === key ? drag.width : widths[key];

	function onWidth(key: string, width: number | null, settled: boolean): void {
		drag = settled || width === null ? null : { key, width };
		if (settled) onwidthchange?.(key, width);
	}
</script>

<table class={TABLE}>
	<thead>
		<tr>
			{#each cols as c (c.key)}
				{@const w = widthOf(c.key)}
				<th
					class={HEAD_CELL}
					style={w === undefined ? undefined : `width:${w}px;min-width:${w}px;max-width:${w}px`}
					aria-label={c.label}
					aria-sort={table.sortKey === c.key
						? table.sortDir === 'asc'
							? 'ascending'
							: 'descending'
						: undefined}
				>
					{#if holdsValue(c)}
						<button
							type="button"
							class={[
								'hover:text-foreground focus-visible:ring-ring flex w-full min-w-0 items-center gap-1 outline-none focus-visible:ring-2',
								c.numeric && 'justify-end',
							]}
							onclick={() => table.toggleSort(c)}
							title="Sort by {c.label}"
						>
							<span class="truncate">{c.label}</span>
							{#if table.sortKey === c.key}
								{#if table.sortDir === 'asc'}
									<ArrowUp class="text-foreground size-3 shrink-0" aria-hidden="true" />
								{:else}
									<ArrowDown class="text-foreground size-3 shrink-0" aria-hidden="true" />
								{/if}
							{/if}
						</button>
					{:else}
						<span class="sr-only">{c.label}</span>
					{/if}
					<ColumnResizer
						label={c.label}
						onwidth={(width, settled) => onWidth(c.key, width, settled)}
					/>
				</th>
			{/each}
		</tr>
		{#if table.filtering}
			<!-- Under the head, whose height it is offset by. -->
			<tr>
				{#each cols as c (c.key)}
					<th class="bg-card border-border sticky top-8 z-10 border-b px-1.5 py-1 font-normal">
						{#if holdsValue(c)}
							<Input
								type="text"
								size="xs"
								inputmode={c.numeric ? 'decimal' : 'text'}
								bind:value={table.filters[c.key]}
								placeholder={c.numeric ? 'at least' : 'contains'}
								aria-label={c.numeric ? `Minimum ${c.label}` : `Filter ${c.label}`}
								class={c.numeric ? 'min-w-16 text-right' : 'min-w-16'}
							/>
						{/if}
					</th>
				{/each}
			</tr>
		{/if}
	</thead>
	<tbody>
		{#each listed as hit (hitKey(hit))}
			{@const key = hitKey(hit)}
			<tr
				class={rowLook(activeKey === key)}
				tabindex="0"
				aria-selected={activeKey === key}
				onclick={(event) => {
					if (isPlainClick(event)) onselect?.(hit);
				}}
				onkeydown={(event) => {
					if (event.target !== event.currentTarget) return;
					if (event.key !== 'Enter' && event.key !== ' ') return;
					event.preventDefault();
					onselect?.(hit);
				}}
			>
				{#each cols as c (c.key)}
					{@const w = widthOf(c.key)}
					{#if c.key === 'play'}
						{@const playing = audioPreview.isPlaying(key)}
						{@const failed = audioPreview.isFailed(view.docId(hit))}
						{@const start = view.time(hit)?.start ?? 0}
						{@const end = view.time(hit)?.end ?? 0}
						<td class={[CELL, 'w-px pr-0']}>
							<!-- One element plays for every button: a second row's clip pauses the first's. -->
							<button
								type="button"
								disabled={failed}
								title={failed
									? 'The recording could not be loaded'
									: playing
										? 'Pause'
										: `Play ${fmtTime(start)}–${fmtTime(end)}`}
								aria-label={playing ? 'Pause clip' : 'Play clip'}
								aria-pressed={playing}
								onclick={(e) => {
									e.stopPropagation();
									audioPreview.toggle({ key, docId: view.docId(hit), start, end });
								}}
								class={[
									'enabled:hover:bg-muted enabled:hover:text-foreground focus-visible:ring-ring inline-flex size-6 items-center justify-center rounded-sm transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed',
									playing ? 'text-primary' : 'text-muted-foreground',
								]}
							>
								{#if playing}<Pause class="size-3.5" />{:else}<Play class="size-3.5" />{/if}
							</button>
						</td>
					{:else if c.key === 'thumbnail'}
						<td class={[CELL, 'w-px']}>
							<RowPreview
								row={hit}
								class="bg-muted h-8 w-12 max-w-none rounded-xs object-cover object-top"
							/>
						</td>
					{:else if c.key === 'text'}
						{@const body = view.body(hit)}
						<td
							class={[CELL, 'text-foreground max-w-[36rem] min-w-48']}
							style={w === undefined ? undefined : `max-width:${w}px;min-width:0`}
							title={body}
						>
							<div class={wrap ? '[overflow-wrap:anywhere]' : 'truncate'}>
								<!-- highlight() escapes, then marks the matches: safe to inject. -->
								<!-- eslint-disable-next-line svelte/no-at-html-tags -->
								{@html highlight(body)}
							</div>
						</td>
					{:else}
						{@const wraps = wrap && wrapKeys.has(c.key)}
						<td
							class={[
								CELL,
								'max-w-[20rem]',
								wrapKeys.has(c.key) ? 'text-foreground' : 'text-muted-foreground',
								c.numeric && 'text-right tabular-nums',
								wraps ? 'break-words whitespace-normal' : 'truncate whitespace-nowrap',
							]}
							style={w === undefined ? undefined : `max-width:${w}px`}
							title={c.render(hit)}
						>
							{said(c, hit)}
						</td>
					{/if}
				{/each}
			</tr>
		{/each}
	</tbody>
</table>
{#if listed.length === 0 && hits.length > 0}
	<p class="text-muted-foreground px-3 py-6 text-center text-xs">
		None of the {hits.length.toLocaleString()} rows listed holds what the columns’ fields ask.
	</p>
{/if}
