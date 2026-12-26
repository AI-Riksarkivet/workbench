<script lang="ts">
	/**
	 * A plain table's rows: the dataset's tables to choose from, its rows a page at a time in the
	 * table's own order or sorted by a column Lance orders, narrowed by filters on its columns (`#lib/plain/filters.ts`:
	 * added from the toolbar, a column's menu or a cell's), a text search where a column carries a
	 * full-text index, and the rows ranked by similarity to one where a vector column carries a vector
	 * index (`#lib/plain/plain.svelte.ts`), or the rows a Graph or Tree node stands for, read from the
	 * node's own door (the rows the node's count counted, in the table's order, from the same read). Each
	 * cell is written by its column's kind; a row opens in the inspector's Row panel. What the table cannot do stays on
	 * screen, disabled, with the reason. While another page of the table is read, the one shown stays, dimmed, so the
	 * table never empties and jumps; the first is awaited as the table's own columns over placeholders.
	 */
	import {
		Download,
		ArrowDown,
		ArrowUp,
		ChevronLeft,
		ChevronRight,
		EllipsisVertical,
		EyeOff,
		Filter,
		ListFilter,
		Search,
		SearchX,
		TriangleAlert,
	} from '@lucide/svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as Combobox from '@ui-kit/core/combobox';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import * as Empty from '@ui-kit/core/empty';
	import { MiddleTruncation } from '@ui-kit/core/middle-truncation';
	import * as Popover from '@ui-kit/core/popover';
	import { SearchInput } from '@ui-kit/core/search-input';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { Switch } from '@ui-kit/core/switch';
	import { isPlainClick } from '@ui-kit/core/utils';
	import { tableRows, type ColumnView, type PlainPage } from '#lib/api/datasets.api.ts';
	import { aloneKey, nodeRows, type Extent, type NodeRows } from '#lib/api/derived.api.ts';
	import type { RowFilter } from '#lib/api/row-filters.ts';
	import ColumnsMenu from '#lib/explore/components/columns-menu.svelte';
	import { plainPanes } from '#lib/explore/pane-capabilities.ts';
	import BlobCell from '#lib/plain/BlobCell.svelte';
	import {
		blobSize,
		cellIsCut,
		cellText,
		leftOut,
		numeric,
		PAGE_CHARS,
		unsortable,
	} from '#lib/plain/cells.ts';
	import UnreadCell from '#lib/plain/UnreadCell.svelte';
	import { kindIcon } from '#lib/plain/column-icons.ts';
	import FilterEditor from '#lib/plain/FilterEditor.svelte';
	import { cellFilter, filterLabel, goneFilters, MAX_FILTERS } from '#lib/plain/filters.ts';
	import NoTable from '#lib/plain/NoTable.svelte';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import { download } from '#lib/csv.ts';
	import { rowsCsv } from '#lib/plain/rows-csv.ts';
	import { qualifiedTable } from '#lib/plain/tables.ts';
	import ColumnResizer from '#lib/dock/ColumnResizer.svelte';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import DownloadCsv from '#lib/dock/DownloadCsv.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import {
		bothCuts,
		extentCut,
		range,
		rangeOfMore,
		type FooterFields,
	} from '#lib/dock/panel-footer.ts';
	import { CELL, FIRST_CELL, FIRST_HEAD, HEAD_CELL, rowLook, TABLE } from '#lib/dock/table-look.ts';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { refusesRequest, statusOf } from '#lib/failure.ts';
	import { writtenVersion } from '#lib/api/reading.ts';

	const uid = $props.id();
	const facts = $derived(plain.facts);
	const table = $derived(plain.table);
	const node = $derived(plain.node);
	const info = $derived(facts && table ? (facts.tables[table] ?? null) : null);
	const version = $derived(info ? writtenVersion(info) : null);
	/** The filters on a column the table no longer has, as a link or a Refresh may leave them: said, and not asked. */
	const gone = $derived(
		info
			? goneFilters(
					plain.rows.filters,
					info.columns.map((c) => c.name),
				)
			: [],
	);
	const asked = $derived(plain.rows.filters.filter((f) => !gone.includes(f)));
	const read = $derived(
		facts && table && node && version !== null
			? nodeRows({
					dataset: facts.id,
					table,
					version,
					node,
					offset: plain.rows.offset,
					limit: plain.rows.limit,
				})
			: facts && table && version !== null
				? tableRows({
						dataset: facts.id,
						table,
						rows: { ...$state.snapshot(plain.rows), filters: asked },
						version,
					})
				: null,
	);
	/** The page read last, shown while the next is read: of this table alone, and never past a read that failed. */
	let last: PlainPage | NodeRows | null = null;
	const held = $derived.by(() => {
		if (read?.current) return (last = read.current);
		const same =
			facts !== null && table !== null && last?.qualified === qualifiedTable(facts.id, table);
		return same ? last : null;
	});
	const page = $derived(read !== null && !(read.error && !read.current) ? held : null);
	const isStale = $derived(page !== null && page !== (read?.current ?? null));
	/** What a node's rows were decided over: a sample of a large table, or a read cut short. */
	const isNodeRows = (read: PlainPage | NodeRows): read is NodeRows => 'extent' in read;
	const nodeExtent = $derived<Extent | null>(page && isNodeRows(page) ? page.extent : null);
	/** Whether they are the rows of several of the graph's nodes, called together what the graph called them. */
	const several = $derived(node?.of === 'graph' && node.with !== undefined);
	/** "under" a node: its rows and every row below it; "at" a tree's "(itself)" leaf: its rows alone. */
	const nodeWord = $derived(
		node?.of === 'graph' ? 'naming' : node && aloneKey(node.key) ? 'at' : 'at or under',
	);
	/** The table's columns, known still once a read of it is refused, so the sort or the filter that was can be changed. */
	const columns = $derived(held?.columns ?? []);
	/** The columns drawn: all but those the reader hid. */
	const shown = $derived(columns.filter((column) => !plain.hidden.includes(column.name)));
	/** Each shown column as the answer holds it, read cell by cell for the rows the table lists. */
	const cells = $derived(page ? shown.map((column) => page.rows.cells(column.name)) : []);
	const valueAt = (at: number, row: number): unknown => cells[at]?.(row) ?? null;
	const isUnread = (column: ColumnView): boolean => page?.unread.has(column.name) ?? false;
	const isRanked = $derived(plain.rows.q !== null || plain.rows.near !== null);
	const panes = $derived(plainPanes(columns, facts?.read_only ?? null));
	const tables = $derived(Object.keys(facts?.tables ?? {}).sort());

	/** What the box holds: the search the rows are listed by (typed here, or set by a link or a view), until typed over. */
	let draft = $derived(plain.rows.q ?? '');

	const failure = (err: unknown): string =>
		typeof err === 'object' && err !== null && 'body' in err
			? String((err as { body: { message?: unknown } }).body.message)
			: String(err);

	/** Whether the list of tables is open. */
	let choosing = $state(false);

	/** The blob columns whose cells the browser could not draw as pictures. */
	const notPictures = new SvelteSet<string>();

	/** The filter form, open on the filter being changed (`at`), or on a new one, of a column where one was chosen. */
	let editing = $state.raw<{
		at: number | null;
		start: RowFilter | { column: string } | null;
	} | null>(null);
	const isFull = $derived(plain.rows.filters.length >= MAX_FILTERS);

	function applyFilter(filter: RowFilter): void {
		const at = editing?.at ?? null;
		const held = plain.rows.filters;
		editing = null;
		plain.filterBy(at === null ? [...held, filter] : held.map((f, i) => (i === at ? filter : f)));
	}

	/** The cell whose menu is open: a right click's, one menu for the table. A column's own menu, which the keyboard
	 *  reaches, filters by any value. */
	let menu = $state.raw<{
		column: ColumnView;
		row: number;
		at: number;
		anchor: HTMLElement;
	} | null>(null);
	const menuFilters = $derived.by(() => {
		if (menu === null) return null;
		const value = valueAt(menu.at, menu.row);
		const cut = cellIsCut(menu.column, value, PAGE_CHARS) || isUnread(menu.column);
		return {
			only: cellFilter(menu.column, value, 'eq', cut),
			not: cellFilter(menu.column, value, 'ne', cut),
			why: isUnread(menu.column)
				? `The page does not read the values of ${menu.column.name}, so none can be asked for.`
				: cut
					? 'This value is not shown whole, so it cannot be asked for.'
					: null,
		};
	});
	/** Why the rows cannot be sorted by `column` now, or null where they can. */
	const unsorted = (column: ColumnView): string | null =>
		!column.sortable
			? unsortable(column)
			: node
				? 'A node’s rows stay in the table’s order'
				: isRanked
					? 'Search results stay in their own order'
					: null;
	const addFilter = (filter: RowFilter): void => plain.filterBy([...plain.rows.filters, filter]);

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		plain.search(draft);
	}

	function clearSearch(): void {
		draft = '';
		plain.search('');
	}

	function open(rowid: number): void {
		if (!page) return;
		const { table, version, committed_at, qualified } = page;
		plain.opened = { table, rowid, version, committed_at, qualified };
		dockControl.inspect();
	}

	const from = $derived(page && page.rows.length > 0 ? page.offset + 1 : 0);
	const to = $derived(page ? page.offset + page.rows.length : 0);
	/** The rows the table lists, by their Lance row id. */
	const listed = $derived(page ? Array.from(page.rowids, (rowid, at) => ({ rowid, at })) : []);
	const things = $derived(
		plain.rows.q
			? 'matches'
			: plain.rows.near !== null
				? 'nearest rows'
				: node
					? several
						? 'rows of the graph selection'
						: `rows ${nodeWord} ${node.name}`
					: asked.length > 0
						? 'matching rows'
						: 'rows',
	);
	/** What the footer says of the rows listed: their place among what matches, and what a node's count was decided
	 *  over where a sample or a bound decided it. */
	const footer = $derived<FooterFields>(
		page
			? {
					shown: page.counted ? range(from, to, page.total, things) : rangeOfMore(from, to, things),
					cut: bothCuts(
						nodeExtent
							? extentCut(nodeExtent)
							: page.counted
								? null
								: {
										text: 'Not counted',
										detail:
											'Counting every row these filters admit would read the whole of a large column, so the table is read as far as this page. An index on the column would let it be counted.',
									},
						leftOut(page),
					),
					ms: read?.ms ?? null,
					settling: isStale,
				}
			: { shown: null },
	);

	/** The rows listed as a file: the columns shown, each cell as the table writes it. */
	$effect(() =>
		pageActions.offer(() => [
			{
				key: 'csv',
				title: 'Download CSV',
				icon: Download,
				unavailable: listed.length === 0 ? 'no row is listed' : undefined,
				run: () => {
					const { name, text } = csv();
					download(document, name, text);
				},
			},
		]),
	);
	function csv(): { name: string; text: string } {
		if (!page) throw new Error('no page is listed');
		return rowsCsv(page, shown, {
			dataset: facts?.id ?? '',
			from,
			to,
			ranked: page.scores === null ? null : plain.rows.near === null ? 'Score' : 'Distance',
		});
	}
</script>

{#snippet scope()}
	{#if tables.length > 1}
		<div class="w-40">
			<Combobox.Root bind:open={choosing}>
				<Combobox.Trigger size="xs" aria-label="Table: {table}">
					<MiddleTruncation text={table ?? ''} class="font-mono" />
				</Combobox.Trigger>
				<Combobox.Content size="xs" label="Find a table" noun={{ one: 'table', other: 'tables' }}>
					<Combobox.Input placeholder="Find a table…" />
					<Combobox.Empty />
					<Combobox.List aria-label="Tables">
						{#each tables as name (name)}
							<Combobox.Item
								value={name}
								onSelect={() => {
									choosing = false;
									plain.choose(name);
								}}
							>
								<MiddleTruncation text={name} class="flex-1 font-mono" />
								<span class="text-muted-foreground pl-3 text-xs tabular-nums"
									>{facts?.tables[name]?.row_count.toLocaleString()}</span
								>
							</Combobox.Item>
						{/each}
					</Combobox.List>
				</Combobox.Content>
			</Combobox.Root>
		</div>
	{:else if table}
		<span class="pl-1 font-mono text-xs">{table}</span>
	{/if}
	<FitItem id="rows-search" steps="truncate:6:96" class="w-56">
		<form class="flex w-full min-w-0 items-center gap-1" role="search" onsubmit={submit}>
			<SearchInput
				size="xs"
				class="w-full"
				label="Search the rows"
				clearLabel="Empty the search box"
				data-dataset-search
				bind:value={draft}
				disabled={!('column' in panes.search)}
				aria-describedby={'why' in panes.search ? 'no-search' : undefined}
				placeholder={columns.length === 0
					? 'Search the rows…'
					: 'column' in panes.search
						? `Search ${panes.search.column}…`
						: 'Not searchable'}
				title={'why' in panes.search ? `Not searchable: ${panes.search.why}` : undefined}
			/>
			{#if 'why' in panes.search && columns.length > 0}
				<span id="no-search" class="sr-only">Text search is not available: {panes.search.why}.</span
				>
			{/if}
		</form>
	</FitItem>
{/snippet}

{#snippet filters()}
	<Popover.Root
		open={editing !== null}
		onOpenChange={(open) => (editing = open ? { at: null, start: null } : null)}
	>
		<FitItem id="rows-add-filter" steps="icon:2">
			<FitTip tip="Add a filter on a column">
				{#snippet control(props)}
					<Popover.Trigger
						{...props}
						class={buttonVariants({ variant: 'ghost', size: 'xs' })}
						aria-label="Add filter"
						disabled={isFull || columns.length === 0}
					>
						<Filter /><span data-fit-word>Add filter</span>
					</Popover.Trigger>
				{/snippet}
			</FitTip>
		</FitItem>
		<Popover.Content align="start" class="w-80 p-3" aria-label="Filter the rows">
			{#if editing}
				<FilterEditor {columns} start={editing.start} onapply={applyFilter} />
			{/if}
		</Popover.Content>
	</Popover.Root>
	{#each plain.rows.filters as filter, i (i)}
		{@const label = filterLabel(filter)}
		{@const isGone = gone.includes(filter)}
		<FitItem id="rows-filter-{i}" steps="truncate:4:72">
			<FilterChip
				{label}
				title={isGone
					? `The table no longer has the column ${filter.column}: this filter is not used`
					: label}
				gone={isGone}
				clear="Remove the filter {label}"
				onclear={() => plain.filterBy(plain.rows.filters.filter((_, at) => at !== i))}
				onedit={isGone || columns.length === 0
					? undefined
					: () => (editing = { at: i, start: filter })}
			/>
		</FitItem>
	{/each}
	{#if isRanked}
		<FitItem id="rows-chip" steps="truncate:5:72">
			<FilterChip
				label={plain.rows.q ? `“${plain.rows.q}”` : `Like row ${plain.rows.near}`}
				clear={plain.rows.q ? 'Clear the search' : 'Clear the similar rows'}
				onclear={clearSearch}
			/>
		</FitItem>
	{:else if node}
		<FitItem id="rows-chip" steps="truncate:5:72">
			<FilterChip
				label={several
					? `Graph: ${node.name}`
					: `${node.of === 'graph' ? 'Node' : nodeWord === 'at' ? 'At' : 'Under'} “${node.name}”`}
				title={several
					? undefined
					: `The rows ${nodeWord} ${node.name}, as the ${node.of} counted them`}
				clear="Clear the {node.of}’s {several ? 'selection' : 'node'}"
				onclear={clearSearch}
			/>
		</FitItem>
	{/if}
{/snippet}

{#snippet modes()}
	<FitItem id="rows-columns" steps="icon:1">
		<ColumnsMenu
			columns={columns.map((c) => ({ key: c.name, label: c.name }))}
			shown={shown.map((c) => c.name)}
			ontoggle={(name) => plain.toggleColumn(name)}
		>
			<label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 select-none">
				<Switch bind:checked={plain.wrap} aria-label="Wrap text in the text columns" />
				<span>Wrap text</span>
			</label>
		</ColumnsMenu>
	</FitItem>
{/snippet}

{#snippet more()}
	<DownloadCsv count={listed.length} file={csv} />
	<PanelHelp
		title="How to read the rows"
		items={[
			'Click a column’s name to sort by it, where Lance can order it; its menu filters by it or hides it.',
			'Right-click a value to list only the rows holding it, or every other one.',
			'Filters are met together, and narrow a search, a sort and the nearest rows alike.',
			'Search finds rows by the words of a column with a full-text index, best first.',
			'Click a row to see it in full in Row, which finds the rows most like it where a vector index is.',
			'Download CSV writes the rows listed as they are shown; a text a spreadsheet would run gets an apostrophe before it.',
		]}
	/>
{/snippet}

{#snippet controls()}
	{#if page && (page.total > page.limit || page.offset > 0)}
		<nav class="flex items-center gap-0.5" aria-label="Row pages">
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Previous page"
				disabled={page.offset === 0}
				onclick={() => plain.turn(page.offset - page.limit)}><ChevronLeft /></Button
			>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Next page"
				disabled={to >= page.total}
				onclick={() => plain.turn(page.offset + page.limit)}><ChevronRight /></Button
			>
		</nav>
	{/if}
{/snippet}

{#snippet action()}
	<SendAction keys={[]} total={listed.length} from={null} origin="rows" />
{/snippet}

{#snippet head(column: ColumnView, first: boolean)}
	{@const Icon = kindIcon(column.kind)}
	{@const isSorted = plain.rows.sort === column.name && !isRanked}
	{@const isNumber = numeric(column.kind)}
	{@const width = plain.widths[column.name]}
	{@const why = unsorted(column)}
	<th
		class={[HEAD_CELL, first && FIRST_HEAD]}
		aria-label="{column.name} {column.kind}"
		style={width ? `width:${width}px;min-width:${width}px;max-width:${width}px` : undefined}
		aria-sort={isSorted ? (plain.rows.order === 'asc' ? 'ascending' : 'descending') : undefined}
	>
		<span class={['flex items-center gap-1.5', isNumber && 'flex-row-reverse']}>
			<Icon class="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
			{#if why === null}
				<button
					type="button"
					class="hover:text-foreground focus-visible:ring-ring inline-flex min-w-0 items-center gap-1 outline-none focus-visible:ring-2"
					onclick={() => plain.sortBy(column.name)}
					title="{column.name} · {column.arrow_type}"
				>
					<span class="truncate">{column.name}</span>
					{#if isSorted}
						{#if plain.rows.order === 'asc'}
							<ArrowUp class="text-foreground size-3 shrink-0" aria-hidden="true" />
						{:else}
							<ArrowDown class="text-foreground size-3 shrink-0" aria-hidden="true" />
						{/if}
					{/if}
				</button>
			{:else}
				<span class="truncate" title={why}>{column.name}</span>
			{/if}
			<DropdownMenu.Root>
				<DropdownMenu.Trigger
					class="hover:text-foreground hover:bg-accent focus-visible:ring-ring data-[state=open]:bg-accent -my-1 inline-flex size-5 shrink-0 items-center justify-center opacity-0 outline-none group-hover/head:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 data-[state=open]:opacity-100"
					title="Column options"
				>
					<EllipsisVertical class="size-3.5" aria-hidden="true" /><span class="sr-only"
						>options</span
					>
				</DropdownMenu.Trigger>
				<DropdownMenu.Content
					align="start"
					aria-label="Column {column.name}"
					aria-describedby={why === null ? undefined : `${uid}-unsorted`}
				>
					<DropdownMenu.Label class="font-mono text-xs normal-case"
						>{column.name} · {column.arrow_type}</DropdownMenu.Label
					>
					{#if why === null}
						<DropdownMenu.Item class="text-xs" onSelect={() => plain.sort(column.name, 'asc')}>
							<ArrowUp /> Sort ascending
						</DropdownMenu.Item>
						<DropdownMenu.Item class="text-xs" onSelect={() => plain.sort(column.name, 'desc')}>
							<ArrowDown /> Sort descending
						</DropdownMenu.Item>
					{:else}
						<!-- The menu's own description: the keyboard reaches no name in the head that says it. -->
						<p id="{uid}-unsorted" class="text-muted-foreground max-w-56 px-2 py-1.5 text-xs">
							{why}.
						</p>
					{/if}
					<DropdownMenu.Item
						class="text-xs"
						disabled={column.operators.length === 0 || isFull}
						onSelect={() => (editing = { at: null, start: { column: column.name } })}
					>
						<Filter /> Filter by this column
					</DropdownMenu.Item>
					<DropdownMenu.Item
						class="text-xs"
						disabled={shown.length === 1}
						onSelect={() => plain.toggleColumn(column.name)}
					>
						<EyeOff /> Hide this column
					</DropdownMenu.Item>
				</DropdownMenu.Content>
			</DropdownMenu.Root>
		</span>
		<ColumnResizer label={column.name} onwidth={(px) => plain.setWidth(column.name, px)} />
	</th>
{/snippet}

{#snippet heads()}
	<thead>
		<tr>
			{#if isRanked}
				<th class={[HEAD_CELL, FIRST_HEAD, 'text-right']}>{plain.rows.q ? 'Score' : 'Distance'}</th>
			{/if}
			{#each shown as column, c (column.name)}{@render head(column, c === 0 && !isRanked)}{/each}
		</tr>
	</thead>
{/snippet}

{#snippet value(column: ColumnView, at: number, row: { rowid: number; at: number })}
	{@const held = valueAt(at, row.at)}
	{@const text = cellText(column, held, PAGE_CHARS)}
	{#if isUnread(column)}
		<UnreadCell {column} />
	{:else if held === null || held === undefined}
		<span class="text-muted-foreground/70 italic">null</span>
	{:else if column.kind === 'blob' && page && facts}
		<BlobCell
			dataset={facts.id}
			item={{
				role: 'cell',
				table: page.qualified,
				column: column.name,
				row: row.rowid,
				version: writtenVersion(page),
			}}
			size={blobSize(held)}
			draw={!notPictures.has(column.name)}
			onrefused={() => notPictures.add(column.name)}
		/>
	{:else if column.kind === 'text' && plain.wrap}
		<span class="line-clamp-6 [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</span>
	{:else}
		<span
			class={[
				'block truncate',
				(column.kind === 'json' || column.kind === 'other') &&
					'text-muted-foreground font-mono text-xs',
			]}
			title={column.kind === 'text' || column.kind === 'json' ? text : undefined}>{text}</span
		>
	{/if}
{/snippet}

{#snippet waiting()}
	<!-- The table's own columns over placeholders: what is coming, where it will stand. -->
	<p class="sr-only" role="status">Reading the rows…</p>
	<table class={TABLE} aria-hidden="true">
		<thead>
			<tr>
				{#each info?.columns ?? [] as column (column.name)}
					<th class={HEAD_CELL}>{column.name}</th>
				{/each}
			</tr>
		</thead>
		<tbody>
			{#each { length: 14 }, i (i)}
				<tr>
					{#each info?.columns ?? [] as column, c (column.name)}
						<td class={CELL}
							><Skeleton
								class="h-3"
								style="width:{column.arrow_type.includes('string')
									? 45 + ((i * 7 + c * 13) % 45)
									: 40}%"
							/></td
						>
					{/each}
				</tr>
			{/each}
		</tbody>
	</table>
{/snippet}

<PanelFrame
	name="Rows"
	scopeLabel="Search"
	{scope}
	{filters}
	{modes}
	{more}
	{footer}
	{controls}
	{action}
>
	<div class="flex h-full min-h-0 flex-col">
		{#if plain.missing && table}
			<p class="text-muted-foreground px-3 py-1.5 text-xs" role="status">
				This dataset holds no table <span class="font-mono">{plain.missing}</span>: showing
				<span class="font-mono">{table}</span>.
			</p>
		{/if}
		{#if facts && Object.keys(facts.unreadable).length > 0}
			<ul class="text-muted-foreground px-3 py-1.5 text-xs" role="status">
				{#each Object.entries(facts.unreadable) as [name, reason] (name)}
					<li><span class="font-mono">{name}</span> could not be opened: {reason}</li>
				{/each}
			</ul>
		{/if}
		{#if gone.length > 0}
			<p class="text-muted-foreground px-3 py-1.5 text-xs" role="status">
				{#each [...new Set(gone.map((f) => f.column))] as name, i (name)}{i > 0 ? ', ' : ''}<span
						class="text-foreground font-mono">{name}</span
					>{/each}
				{gone.length === 1 ? 'is a column' : 'are columns'} this table no longer has: the rows are not
				filtered by {gone.length === 1 ? 'it' : 'them'}.
			</p>
		{/if}

		<div class="cut-lines min-h-0 flex-1 overflow-auto">
			{#if read?.error && !page}
				{@const sorted = !isRanked && !node ? plain.rows.sort : null}
				{@const filtered = asked.length > 0}
				<!-- The viewer refuses the request itself only for what it asks: any other failure is no fault of these. -->
				{#if refusesRequest(statusOf(read.error) ?? 0) && (filtered || sorted !== null)}
					<!-- The head stays: a column's name sorts by it another way, or no more, and its menu by another. -->
					{#if shown.length > 0}<table class={TABLE}>{@render heads()}</table>{/if}
					<Empty.Root size="sm" class="py-10">
						<Empty.Header>
							<Empty.Media variant="icon"><TriangleAlert /></Empty.Media>
							<Empty.Title>
								{sorted === null
									? 'These filters could not be applied'
									: filtered
										? 'This sort and these filters could not be applied'
										: `Could not sort by ${sorted}`}
							</Empty.Title>
							<Empty.Description>
								<span role="alert">{failure(read.error)}</span>
							</Empty.Description>
						</Empty.Header>
						<Empty.Content>
							{#if filtered}
								<Button variant="secondary" size="sm" onclick={() => plain.filterBy([])}
									>Clear the filters</Button
								>
							{/if}
							{#if sorted !== null}
								<Button variant="secondary" size="sm" onclick={() => plain.unsort()}
									>Clear the sort</Button
								>
							{/if}
						</Empty.Content>
					</Empty.Root>
				{:else}
					<p class="text-destructive-ink p-3 text-sm" role="alert">
						The rows could not be read: {failure(read.error)}
						<Button variant="ghost" size="xs" onclick={() => void read.refresh()}>Try again</Button>
					</p>
				{/if}
			{:else if !read}
				<NoTable />
			{:else if !page}
				{@render waiting()}
			{:else}
				{#if read?.error}
					<p class="text-destructive-ink px-3 py-1.5 text-xs" role="alert">{failure(read.error)}</p>
				{/if}
				<table
					class={[TABLE, 'transition-opacity duration-(--duration-fast)', isStale && 'opacity-60']}
					aria-busy={isStale}
				>
					{@render heads()}
					<tbody>
						{#each listed as row (row.rowid)}
							{@const isOpen = plain.opened?.rowid === row.rowid}
							<tr
								class={rowLook(isOpen)}
								tabindex="0"
								aria-selected={isOpen}
								onclick={(e) => {
									if (isPlainClick(e)) open(row.rowid);
								}}
								onkeydown={(e) => {
									if (e.target !== e.currentTarget) return;
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										open(row.rowid);
									}
								}}
							>
								{#if isRanked}
									<td class={[CELL, FIRST_CELL, 'text-muted-foreground text-right tabular-nums']}
										>{page.scores?.[row.at]?.toFixed(3) ?? ''}</td
									>
								{/if}
								{#each shown as column, c (column.name)}
									{@const width = plain.widths[column.name]}
									<td
										class={[
											CELL,
											c === 0 && !isRanked && FIRST_CELL,
											column.kind === 'text' ? 'max-w-[28rem]' : 'max-w-[16rem] whitespace-nowrap',
											numeric(column.kind) && 'text-right tabular-nums',
										]}
										style={width ? `max-width:${width}px` : undefined}
										oncontextmenu={(e) => {
											e.preventDefault();
											menu = { column, row: row.at, at: c, anchor: e.currentTarget };
										}}
									>
										{@render value(column, c, row)}
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
				{#if listed.length === 0}
					<Empty.Root size="sm" class="py-10">
						<Empty.Header>
							<Empty.Media variant="icon"><SearchX /></Empty.Media>
							<Empty.Title>
								{plain.rows.q
									? 'No row matches this search'
									: node
										? 'No row names this node'
										: asked.length > 0
											? 'No row meets these filters'
											: 'This table holds no rows'}
							</Empty.Title>
						</Empty.Header>
						{#if asked.length > 0}
							<Empty.Content>
								<Button variant="secondary" size="sm" onclick={() => plain.filterBy([])}
									>Clear the filters</Button
								>
							</Empty.Content>
						{/if}
					</Empty.Root>
				{/if}
			{/if}
		</div>
	</div>
	<DropdownMenu.Root open={menu !== null} onOpenChange={(open) => !open && (menu = null)}>
		<DropdownMenu.Content
			customAnchor={menu?.anchor}
			align="end"
			aria-label="Filter by this value"
			onCloseAutoFocus={(e) => e.preventDefault()}
		>
			<DropdownMenu.Item
				class="text-xs"
				disabled={!menuFilters?.only || isFull}
				onSelect={() => menuFilters?.only && addFilter(menuFilters.only)}
			>
				<Filter /> Only this value
			</DropdownMenu.Item>
			<DropdownMenu.Item
				class="text-xs"
				disabled={!menuFilters?.not || isFull}
				onSelect={() => menuFilters?.not && addFilter(menuFilters.not)}
			>
				<EyeOff /> Not this value
			</DropdownMenu.Item>
			{#if menu && menu.column.operators.length > 0}
				<DropdownMenu.Item
					class="text-xs"
					disabled={isFull}
					onSelect={() => menu && (editing = { at: null, start: { column: menu.column.name } })}
				>
					<ListFilter /> Filter by {menu.column.name}…
				</DropdownMenu.Item>
			{/if}
			{#if menuFilters?.why}
				<p class="text-muted-foreground max-w-56 px-2 py-1.5 text-xs">{menuFilters.why}</p>
			{/if}
		</DropdownMenu.Content>
	</DropdownMenu.Root>
</PanelFrame>
