<script lang="ts">
	import Facts from '#lib/explore/components/facts.svelte';
	import SignedImage from '#lib/explore/components/signed-image.svelte';
	import RowPreview from '#lib/explore/components/row-preview.svelte';
	import { cardVariants } from '@ui-kit/core/card';
	import { type Hit, viewForHit } from '@workbench/explorer-api';
	import { chunkTileUrl } from '#lib/explore/media.ts';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { audioPreview } from '#lib/explore/audio-preview.svelte.ts';
	import {
		fmtTime,
		queryTerms,
		makeHighlighter,
		cn,
		hitKey,
		pastTitle,
	} from '#lib/explore/utils.ts';
	import { itemNameParts, itemTitle } from '#lib/item-name.ts';
	import { AudioLines, FileText, Film, Image as ImageIcon, Play, Pause } from '@lucide/svelte';

	type Props = {
		hit: Hit;
		query?: string;
		active?: boolean;
		/** "row" = side-by-side (list); "tile" = thumbnail on top (grid). */
		layout?: 'row' | 'tile';
		/**
		 * Prebuilt highlighter (HTML-escapes + wraps query matches). A list renders
		 * one card per hit, so the parent (hit-list / the grid) compiles the match
		 * RegExp ONCE and passes it down — at ~1000 cards this avoids ~1000 regex
		 * compilations. When omitted (standalone use), we fall back to deriving it
		 * from `query` here so the card stays self-contained.
		 */
		highlight?: (text: string) => string;
		onclick?: () => void;
	};
	let {
		hit,
		query = '',
		active = false,
		layout = 'row',
		highlight: highlightProp,
		onclick,
	}: Props = $props();

	// The active dataset view — every corpus field (title / body / caption /
	// metadata / time / media URLs) is read through it, so this card renders any
	// dataset's schema instead of hardcoded columns.
	const view = activeView();
	const docId = $derived(view.docId(hit));
	const title = $derived(itemTitle(view, hit));
	const body = $derived(view.body(hit));
	const time = $derived(view.time(hit));
	/** What the item is called beside its title: its caption, past what the title says already, else which of its
	 *  document's pages or parts it is. */
	const caption = $derived(
		pastTitle(view.caption(hit) ?? '', title) ||
			(time === null ? itemNameParts(view, hit).place : ''),
	);
	// The chunk's frame beside the thumbnail, signed with the page's other media; none until it is, when it has none,
	// or when the dataset declares no thumbnail, where the preview itself is the frame (`previewUrl`).
	const frame = $derived(viewForHit(hit).hasThumbnail ? chunkTileUrl(hit) : undefined);
	const highlight = $derived(highlightProp ?? makeHighlighter(queryTerms(query)));
	// A caption is marked with the icon of the dataset's own media kind, so a page is not shown as a film.
	const captionKind = $derived(viewForHit(hit).mediaKind);
	const CaptionIcon = $derived(
		captionKind === 'audio'
			? AudioLines
			: captionKind === 'video'
				? Film
				: captionKind === 'image'
					? ImageIcon
					: FileText,
	);

	/** What the dataset declares of the item, each under its word. */
	const facts = $derived(view.facts(hit, time !== null));
	const span = $derived(time ? `${fmtTime(time.start)} – ${fmtTime(time.end)}` : null);
	/** Whether the card shows a picture: a dataset with none to show has no box for one. */
	const pictured = $derived(viewForHit(hit).hasPreview);
</script>

{#snippet playButton(extra: string)}
	<!-- Per-card audio preview — the same shared one-element audioPreview store
       (and row key) as the table's play column, so state syncs across views. -->
	{@const rowKey = hitKey(hit)}
	{@const playing = audioPreview.isPlaying(rowKey)}
	{@const failed = audioPreview.isFailed(docId)}
	{@const clipStart = time?.start ?? 0}
	{@const clipEnd = time?.end ?? 0}
	<button
		type="button"
		disabled={failed}
		title={failed
			? 'The recording could not be loaded'
			: playing
				? 'Pause'
				: `Play ${fmtTime(clipStart)}–${fmtTime(clipEnd)}`}
		aria-label={playing ? 'Pause clip' : 'Play clip'}
		aria-pressed={playing}
		onclick={(e) => {
			e.stopPropagation();
			audioPreview.toggle({ key: rowKey, docId, start: clipStart, end: clipEnd });
		}}
		class={cn(
			'focus-visible:ring-ring inline-flex size-6 items-center justify-center rounded-sm transition-opacity focus-visible:opacity-100 focus-visible:ring-2 focus-visible:outline-none disabled:cursor-not-allowed',
			extra,
			playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
			failed && 'group-hover:opacity-40',
		)}
	>
		{#if playing}
			<Pause class="size-3.5" />
		{:else}
			<Play class="size-3.5" />
		{/if}
	</button>
{/snippet}

{#snippet matched(lines: string)}
	<!-- highlight() escapes, then marks the matches: safe to inject. -->
	<span class={['text-muted-foreground [overflow-wrap:anywhere]', lines]}>
		<!-- eslint-disable-next-line svelte/no-at-html-tags -->
		{@html highlight(body)}
	</span>
{/snippet}

{#snippet captioned()}
	<!-- Beside the facts on one line it alone gives way: a fact is a word and a value, and cut it tells nothing. -->
	{#if caption}
		<span
			class="text-muted-foreground flex min-w-0 items-center gap-1 overflow-hidden text-xs"
			title={caption}
		>
			<CaptionIcon class="size-3 shrink-0" aria-hidden="true" /><span class="truncate"
				>{caption}</span
			>
		</span>
	{/if}
{/snippet}

{#if layout === 'tile'}
	<!-- The play button is a sibling of the card, which is a button itself. -->
	<div class="group relative h-full" data-hit-key={hitKey(hit)}>
		<button
			type="button"
			{onclick}
			aria-pressed={active}
			class={cardVariants({
				interactive: true,
				selected: active,
				class: 'flex h-full w-full flex-col text-left',
			})}
		>
			{#if pictured}
				<div class="bg-muted relative aspect-video w-full overflow-hidden">
					<RowPreview row={hit} class="h-full w-full object-cover object-top" />
					{#if frame}
						<SignedImage
							src={frame}
							class="border-background absolute right-0 bottom-0 h-10 w-16 rounded-tl-xs border-t-2 border-l-2 object-cover object-top"
						/>
					{/if}
					{#if time}
						<span
							class="absolute bottom-1.5 left-1.5 rounded-xs bg-black/70 px-1.5 py-0.5 text-xs text-white tabular-nums"
						>
							{fmtTime(time.start)}
						</span>
					{/if}
				</div>
			{/if}
			<div class="flex w-full flex-1 flex-col gap-1.5 p-3">
				<span
					class={[
						'line-clamp-2 text-sm leading-snug wrap-anywhere',
						!pictured && view.isPlayable && 'pr-7',
					]}>{title}</span
				>
				{@render matched('line-clamp-3 text-xs leading-relaxed')}
				<span class="mt-auto flex min-w-0 flex-col gap-1 pt-1">
					<Facts {facts} span={pictured ? null : span} />
					{@render captioned()}
				</span>
			</div>
		</button>
		{#if view.isPlayable}
			<div class="absolute top-1.5 right-1.5 z-[2] flex gap-1">
				{@render playButton(
					pictured
						? 'bg-black/60 text-white enabled:hover:bg-primary'
						: 'border-border bg-card text-muted-foreground enabled:hover:text-foreground border',
				)}
			</div>
		{/if}
	</div>
{:else}
	<div class="group relative" data-hit-key={hitKey(hit)}>
		<button
			type="button"
			{onclick}
			aria-pressed={active}
			class={cn(
				'flex w-full items-start gap-3 px-3 py-2.5 text-left transition-colors duration-(--duration-fast)',
				'focus-visible:ring-ring outline-none focus-visible:ring-2 focus-visible:ring-inset',
				active ? 'bg-secondary shadow-[inset_2px_0_0_0_var(--primary)]' : 'hover:bg-accent',
			)}
		>
			{#if pictured}
				<div class="bg-muted relative flex h-[60px] w-[88px] flex-none overflow-hidden rounded-sm">
					<RowPreview row={hit} class="h-full w-full object-cover object-top" />
					{#if frame}
						<SignedImage
							src={frame}
							class="border-background absolute right-0 bottom-0 h-5 w-9 rounded-tl-2xs border-t border-l object-cover object-top"
						/>
					{/if}
				</div>
			{/if}

			<!-- The title, the words that matched, then what is known of it: three voices, one line each where it can. -->
			<div class="flex min-w-0 flex-1 flex-col gap-1">
				<span class="truncate text-sm leading-tight">{title}</span>
				{@render matched('line-clamp-2 text-sm leading-snug')}
				<span class="flex min-w-0 items-center gap-x-3">
					<Facts {facts} {span} />
					{@render captioned()}
				</span>
			</div>
		</button>
		{#if view.isPlayable}
			<div class="absolute top-2 right-2 z-[2] flex gap-1">
				{@render playButton(
					'border-border bg-card text-muted-foreground enabled:hover:text-foreground border',
				)}
			</div>
		{/if}
	</div>
{/if}
