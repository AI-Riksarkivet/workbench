<script lang="ts">
	/**
	 * One row in full, the inspector's Row tab: every column with its Arrow type and its value, each value with a button
	 * that copies it as shown, and an image or a recording previewed where a blob cell's bytes say they are one, through
	 * the viewer's signed media links (a signed URL for exactly that cell). A long text, a vector and a list are cut, and
	 * say so (`cellDetail`).
	 *
	 * A plain table's row is the one opened from its rows, by its Lance row id at the version its page was read at. A
	 * described dataset's is what is selected (`explore.active`), read by its key at the versions its page reads
	 * (`rowByKey`): the row the hit is of, or the document's where a whole document was opened and no row carries its key;
	 * where the Player turns a still-image document's pages, the page it shows, each a row of the row table. Its footer
	 * says which.
	 *
	 * Its footer names the row, the table and the version, and its action sends the row to a project where it is an item
	 * of the dataset. On a plain table its toolbar finds the rows most like it, where a vector column carries a vector
	 * index. With no row open it has neither.
	 */
	import { Sparkles, TableProperties } from '@lucide/svelte';
	import { activeTable, viewForHit } from '@workbench/explorer-api/descriptor';
	import { Button } from '@ui-kit/core/button';
	import { CopyButton } from '@ui-kit/core/copy-button';
	import * as Empty from '@ui-kit/core/empty';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { rowByKey, tableRow } from '#lib/api/datasets.api.ts';
	import { documentChunks } from '#lib/api/explore.api.ts';
	import { openedKey, pageShown } from '#lib/explore/doc-parts.ts';
	import type { Hit } from '@workbench/explorer-api';
	import { reading, writtenVersion } from '#lib/api/reading.ts';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { plainPanes } from '#lib/explore/pane-capabilities.ts';
	import { namesByKey, selectionKeys } from '#lib/explore/send.ts';
	import { failureText } from '#lib/failure.ts';
	import { itemName } from '#lib/item-name.ts';
	import { cellDetail } from '#lib/plain/cells.ts';
	import { plain as plainTable } from '#lib/plain/plain.svelte.ts';

	let { plain }: { plain: boolean } = $props();

	const opened = $derived(plain ? plainTable.opened : null);
	const hit = $derived(plain ? null : explore.active);
	const view = $derived(hit ? viewForHit(hit) : null);
	const dataset = $derived(plain ? (plainTable.facts?.id ?? null) : (view?.id ?? null));

	// A still-image document's pages are rows of its row table (`/api/doc-chunks` reads them there): the row shown is the
	// page the Player shows (`pageShown`), so a page turned there is the row read here. Any other item is the row
	// selected.
	const partsRead = $derived(
		hit && view && view.mediaKind === 'image'
			? documentChunks({ dataset: view.id, docId: view.docId(hit) })
			: null,
	);
	const parts = $derived<Hit[]>(partsRead?.current?.rows.objects() ?? []);
	const page = $derived(hit && view ? pageShown(view, parts, hit, openedKey(view, hit)) : -1);
	/** The row shown: the page's own keys over the selected row, or the selected row. */
	const shownHit = $derived<Hit | null>(
		hit && page >= 0 && parts[page] ? { ...hit, ...parts[page] } : hit,
	);
	/** Which row Row shows, in the footer's words. */
	const source = $derived(
		plain ? null : page >= 0 ? `Page ${page + 1} of ${parts.length} in Player` : 'Selected row',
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
		return rowByKey({
			dataset,
			key: view.keyFields.map((field) => String(shownHit[field] ?? '')),
			search: typeof shownHit['_table'] === 'string' ? shownHit['_table'] : activeTable(),
			at: reading.at(dataset),
		});
	});
	const row = $derived(read?.current ?? null);
	const rowid = $derived(row ? row.rowids[0]! : null);
	const fields = $derived(
		(row?.columns ?? []).map((column) => ({
			column,
			media: row?.media[column.name],
			...cellDetail(
				column,
				row?.rows.value(column.name, 0) ?? null,
				row?.unread.has(column.name) ?? false,
			),
		})),
	);
	const similar = $derived(plainPanes(row?.columns ?? [], null).similar);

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
				version: item.view.rowTableVersion,
				mediaKind: item.view.mediaKind,
			}}
			origin="rows"
			busy={row === null ? 'The row is still being read.' : null}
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
	name="Row"
	scope={opened ? scope : undefined}
	more={read ? more : undefined}
	footer={read
		? {
				shown: row
					? [source, `Row id ${rowid}`, `${row.table} v${row.version}`]
							.filter((part) => part !== null)
							.join(' · ')
					: read.error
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
				<Empty.Media variant="icon"><TableProperties /></Empty.Media>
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
	{:else if read.error && !row}
		<p class="text-destructive p-3 text-sm" role="alert">
			The row could not be read: {failureText(read.error)}
		</p>
	{:else if !row}
		<p class="text-muted-foreground p-3 text-sm" role="status">Reading the row…</p>
	{:else}
		<dl class="divide-border/60 divide-y text-xs">
			{#each fields as { column, media, text, cut } (column.name)}
				<div
					class="hover:bg-muted/40 grid grid-cols-[minmax(6rem,min(30%,14rem))_minmax(0,48rem)_1.5rem] items-start gap-x-3 px-3 py-1.5"
				>
					<dt class="min-w-0 py-0.5">
						<span class="text-foreground block font-medium [overflow-wrap:anywhere]"
							>{column.name}</span
						>
						<span
							class="text-muted-foreground block truncate font-mono text-[10px]"
							title={column.arrow_type}>{column.arrow_type}</span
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
						{#if text === null}
							<span class="text-muted-foreground italic">null</span>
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
					{#if text !== null}
						<CopyButton
							value={text}
							label={cut ? `${column.name} as shown, ${cut}` : column.name}
						/>
					{/if}
				</div>
			{/each}
		</dl>
	{/if}
</PanelFrame>
