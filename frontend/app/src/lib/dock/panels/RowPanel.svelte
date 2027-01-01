<script lang="ts">
	/**
	 * One row in full, the inspector's Row tab: every column with its Arrow type and its value, each value with a button
	 * that copies it as shown, and an image or a recording previewed where a blob cell's bytes say they are one, through
	 * the viewer's signed media links (a signed URL for exactly that cell). A long text, a vector and a list are cut, and
	 * say so (`cellDetail`).
	 *
	 * A plain table's row is the one opened from its rows, by its Lance row id at the version its page was read at. A
	 * described dataset's is what is selected (`explore.active`), read by its key at the versions its page reads
	 * (`itemRow`): the row the hit is of, or the document's where a whole document was opened and no row carries its key;
	 * where the Player turns a still-image document's pages, the page it shows, each a row of the row table. Its footer
	 * says which.
	 *
	 * Its footer names the row and its table, and its action sends the row to a project where it is an item
	 * of the dataset. On a plain table its toolbar finds the rows most like it, where a vector column carries a vector
	 * index. With no row open it has neither.
	 */
	import { Sparkles } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { CopyButton } from '@ui-kit/core/copy-button';
	import * as Empty from '@ui-kit/core/empty';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { PANEL_ICONS } from '#lib/dock/panel-icons.ts';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';
	import NoSuchItem from '#lib/explore/components/NoSuchItem.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { tableRow } from '#lib/api/datasets.api.ts';
	import { writtenVersion } from '#lib/api/reading.ts';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { itemRow, missingItem } from '#lib/explore/item-row.ts';
	import { plainPanes } from '#lib/explore/pane-capabilities.ts';
	import { namesByKey, selectionKeys } from '#lib/explore/send.ts';
	import { shownItem } from '#lib/explore/shown-item.svelte.ts';
	import { failureText } from '#lib/failure.ts';
	import { itemName } from '#lib/item-name.ts';
	import { cellDetail } from '#lib/plain/cells.ts';
	import { columnType } from '#lib/schema/words.ts';
	import { plain as plainTable } from '#lib/plain/plain.svelte.ts';

	let { plain }: { plain: boolean } = $props();

	const opened = $derived(plain ? plainTable.opened : null);
	const selected = shownItem(() => (plain ? null : explore.active));
	const view = $derived(selected.view);
	const dataset = $derived(plain ? (plainTable.facts?.id ?? null) : (view?.id ?? null));
	/** The row shown: the page the Player shows of a still-image document, or the selected row. */
	const shownHit = $derived(selected.hit);
	/** Which of the document's pages the row is, where the Player turns them. */
	const page = $derived(
		!plain && selected.page >= 0
			? `Page ${selected.page + 1} of ${selected.pages} in Player`
			: null,
	);

	const read = $derived.by(() => {
		if (dataset === null) return null;
		if (opened)
			return tableRow({
				dataset,
				table: opened.table,
				rowid: opened.rowid,
				version: writtenVersion(opened),
			});
		if (shownHit === null || view === null) return null;
		return itemRow(view, shownHit);
	});
	/** What a link names that the dataset does not have. */
	const missing = $derived.by(() => {
		if (dataset === null || opened || shownHit === null || view === null) return null;
		return missingItem(view, shownHit, itemRow(view, shownHit));
	});
	const row = $derived(missing ? null : (read?.current ?? null));
	const rowid = $derived(row ? row.rowids[0]! : null);
	const fields = $derived(
		(row?.columns ?? []).map((column) => ({
			column,
			media: row?.media[column.name],
			unread: row?.unread.has(column.name) ?? false,
			...cellDetail(
				column,
				row?.rows.value(column.name, 0) ?? null,
				row?.unread.has(column.name) ?? false,
			),
		})),
	);
	/** Why nothing can be done with the row yet, or at all; none once it is read. */
	const unread = $derived(
		row !== null
			? null
			: missing
				? 'This dataset has no such item.'
				: read?.error
					? 'The row could not be read.'
					: 'The row is still being read.',
	);
	const similar = $derived(
		unread === null ? plainPanes(row?.columns ?? [], null).similar : { why: unread },
	);

	/** The hit as the item it is sent as, where the row shown is one of the dataset's items and not a document's own. */
	const item = $derived(
		shownHit !== null &&
			view !== null &&
			(row === null || view.searchTables.some((search) => search.row_table === row.table))
			? { hit: shownHit, view }
			: null,
	);

	function preview(column: string): string | null {
		if (dataset === null || row === null || rowid === null) return null;
		const link = mediaLinks.link(dataset, {
			role: 'cell',
			table: row.qualified,
			column,
			row: rowid,
			version: writtenVersion(row),
		});
		return link?.url ?? null;
	}
</script>

{#snippet scope()}
	<GatedAction
		allowed={!('why' in similar)}
		action="Similar rows"
		reason={'why' in similar ? similar.why : ''}
	>
		<Button variant="ghost" size="xs" onclick={() => opened && plainTable.similarTo(opened.rowid)}
			><Sparkles /> Similar rows</Button
		>
	</GatedAction>
{/snippet}

{#snippet more()}
	<PanelHelp
		title="How to read a row"
		items={[
			'Every column of the row with its type, at the version the page reads.',
			'The button beside a value copies it as it is shown; a value too long to show whole says what was cut.',
			'A cell holding an image or a recording is previewed through a short signed link.',
			...(plain
				? ['Similar rows lists, in Rows, the rows nearest this one by its vector column’s index.']
				: []),
		]}
	/>
{/snippet}

{#snippet action()}
	{#if item}
		<SendAction
			keys={selectionKeys([item.hit], (h) => item.view.keyPath(h))}
			names={namesByKey(
				[item.hit],
				(h) => item.view.keyPath(h),
				(h) => itemName(item.view, h),
			)}
			total={1}
			from={{
				dataset: item.view.id,
				...item.view.readFrom(row?.table ?? null),
				mediaKind: item.view.mediaKind,
			}}
			origin="rows"
			busy={unread}
		/>
	{:else}
		<SendAction
			keys={[]}
			total={1}
			from={null}
			origin="rows"
			refused={plain ? null : 'This is a document’s own row: send its parts, listed in Results.'}
		/>
	{/if}
{/snippet}

<PanelFrame
	name="Values"
	scope={opened ? scope : undefined}
	more={read ? more : undefined}
	footer={read
		? {
				shown: row
					? [page, `${row.table}, row id ${rowid}`].filter((part) => part !== null).join(' · ')
					: read.error || missing
						? null
						: 'Reading the row…',
				ms: row ? read.ms : null,
			}
		: undefined}
	action={read ? action : undefined}
>
	{#if !read}
		<Empty.Root size="sm" class="h-full">
			<Empty.Header>
				<Empty.Media variant="icon"><PANEL_ICONS.row /></Empty.Media>
				<Empty.Title>Nothing selected</Empty.Title>
				<Empty.Description>
					{plain
						? 'Select a row to see each of its values here.'
						: 'Select a result to see each value of its row here.'}
				</Empty.Description>
			</Empty.Header>
		</Empty.Root>
	{:else if read.error && !row && isVersionGone(read.error)}
		<VersionGoneNote />
	{:else if missing}
		<NoSuchItem {...missing} />
	{:else if read.error && !row}
		<p class="text-destructive p-3 text-sm" role="alert">
			The row could not be read: {failureText(read.error)}
		</p>
	{:else if !row}
		<p class="text-muted-foreground p-3 text-sm" role="status">Reading the row…</p>
	{:else}
		<dl class="pb-2 text-xs">
			{#each fields as { column, media, unread, text, cut } (column.name)}
				<div
					class="group/value hover:bg-muted/40 grid grid-cols-[minmax(6rem,min(30%,14rem))_minmax(0,48rem)_1.5rem] items-start gap-x-3 px-3 py-1.5"
				>
					<dt class="min-w-0 py-0.5">
						<span class="text-foreground block font-medium [overflow-wrap:anywhere]"
							>{column.name}</span
						>
						<span class="text-muted-foreground block truncate text-xs" title={column.arrow_type}
							>{columnType(column)}</span
						>
					</dt>
					<dd class="min-w-0 py-0.5">
						{#if media?.startsWith('image/')}
							{@const url = preview(column.name)}
							{#if url}
								<img
									src={url}
									alt="{column.name} of row {rowid}"
									class="bg-muted mb-1 max-h-72 rounded-md border object-contain"
								/>
							{:else}
								<span class="text-muted-foreground block">Loading the image…</span>
							{/if}
						{:else if media?.startsWith('audio/')}
							{@const url = preview(column.name)}
							{#if url}
								<audio controls src={url} class="mb-1 w-full max-w-md"></audio>
							{/if}
						{/if}
						{#if text === null || unread}
							<span class="text-muted-foreground italic">{text ?? 'null'}</span>
						{:else}
							<div
								class={[
									'max-h-64 overflow-y-auto [overflow-wrap:anywhere] whitespace-pre-wrap',
									(column.kind === 'vector' || column.kind === 'json') && 'font-mono',
								]}
							>
								{text}
							</div>
						{/if}
						{#if media}
							<span class="text-muted-foreground block">{media}</span>
						{/if}
						{#if cut}
							<span class="text-muted-foreground block">Shown: {cut}</span>
						{/if}
					</dd>
					{#if text !== null && !unread}
						<!-- One a value, so it is drawn only where the reader points or stands. -->
						<CopyButton
							class="opacity-0 transition-opacity duration-(--duration-fast) group-hover/value:opacity-100 focus-visible:opacity-100"
							value={text}
							label={cut ? `${column.name} as shown, ${cut}` : column.name}
						/>
					{/if}
				</div>
			{/each}
		</dl>
	{/if}
</PanelFrame>
