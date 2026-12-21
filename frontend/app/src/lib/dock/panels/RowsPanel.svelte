<script lang="ts">
	/**
	 * A plain table's rows: the dataset's tables to choose from, its rows a page at a time in the
	 * table's own order or sorted by a column Lance orders, a text search where a column carries a
	 * full-text index, and the rows ranked by similarity to one where a vector column carries a vector
	 * index (`#lib/plain/plain.svelte.ts`), or the rows a Graph or Tree node stands for, read from the
	 * node's own door (the rows the node's count counted, in the table's order, from the same read). Each
	 * cell is written by its column's kind; a row opens in the inspector's Row panel. What the table cannot do stays on
	 * screen, disabled, with the reason.
	 */
	import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Search } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { cellValue } from '@workbench/explorer-api';
	import { tableRows, type ColumnView, type PlainPage } from '#lib/api/datasets.api.ts';
	import { aloneKey, nodeRows, type Extent, type NodeRows } from '#lib/api/derived.api.ts';
	import { plainPanes } from '#lib/explore/pane-capabilities.ts';
	import { cellText, numeric, PAGE_CHARS } from '#lib/plain/cells.ts';
	import NoTable from '#lib/plain/NoTable.svelte';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import FitItem from '#lib/dock/FitItem.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import { extentCut, range, type FooterFields } from '#lib/dock/panel-footer.ts';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { writtenVersion } from '#lib/api/reading.ts';

	const facts = $derived(plain.facts);
	const table = $derived(plain.table);
	const node = $derived(plain.node);
	const info = $derived(facts && table ? (facts.tables[table] ?? null) : null);
	const version = $derived(info ? writtenVersion(info) : null);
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
				? tableRows({ dataset: facts.id, table, rows: $state.snapshot(plain.rows), version })
				: null,
	);
	const page = $derived(read?.current ?? null);
	/** What a node's rows were decided over: a sample of a large table, or a read cut short. */
	const isNodeRows = (read: PlainPage | NodeRows): read is NodeRows => 'extent' in read;
	const nodeExtent = $derived<Extent | null>(page && isNodeRows(page) ? page.extent : null);
	/** "under" a node: its rows and every row below it; "at" a tree's "(itself)" leaf: its rows alone. */
	const nodeWord = $derived(
		node?.of === 'graph' ? 'naming' : node && aloneKey(node.key) ? 'at' : 'at or under',
	);
	const columns = $derived(page?.columns ?? []);
	/** Each shown column as the answer holds it, read cell by cell for the rows the table lists. */
	const vectors = $derived(page ? columns.map((column) => page.rows.column(column.name)) : []);
	/** One cell as the table writes it. */
	const cell = (at: number, row: number): string => {
		const column = columns[at];
		if (!column || !page) return '';
		return cellText(column, cellValue(vectors[at], row), PAGE_CHARS, page.unread.has(column.name));
	};
	const panes = $derived(plainPanes(columns, facts?.read_only ?? null));
	const tables = $derived(Object.keys(facts?.tables ?? {}).sort());

	/** What the box holds: the search the rows are listed by (typed here, or set by a link or a view), until typed over. */
	let draft = $derived(plain.rows.q ?? '');

	const failure = (err: unknown): string =>
		typeof err === 'object' && err !== null && 'body' in err
			? String((err as { body: { message?: unknown } }).body.message)
			: String(err);

	const unsortable = (column: ColumnView): string =>
		`Lance does not order ${column.kind} columns, so ${column.name} cannot be sorted`;

	function submit(event: SubmitEvent): void {
		event.preventDefault();
		plain.search(draft);
	}

	function clearSearch(): void {
		draft = '';
		plain.reset();
	}

	function open(rowid: number): void {
		if (!page) return;
		const { table, version, committed_at, qualified } = page;
		plain.opened = { table, rowid, version, committed_at, qualified };
		dockControl.inspect();
	}

	const first = $derived(page && page.rows.length > 0 ? page.offset + 1 : 0);
	const last = $derived(page ? page.offset + page.rows.length : 0);
	/** The rows the table lists, by their Lance row id. */
	const listed = $derived(page ? Array.from(page.rowids, (rowid, at) => ({ rowid, at })) : []);
	/** What the footer says of the rows listed: their place among what matches, and what a node's count was decided
	 *  over where a sample or a bound decided it. */
	const footer = $derived<FooterFields>(
		page
			? {
					shown: range(
						first,
						last,
						page.total,
						plain.rows.q
							? 'matches'
							: plain.rows.near !== null
								? 'nearest rows'
								: node
									? `rows ${nodeWord} ${node.name}`
									: 'rows',
					),
					cut: nodeExtent ? extentCut(nodeExtent) : null,
					ms: read?.ms ?? null,
				}
			: { shown: null },
	);
</script>

{#snippet scope()}
	{#if tables.length > 1}
		<label class="flex items-center gap-1.5 text-xs">
			<span class="text-muted-foreground">Table</span>
			<select
				class="border-input bg-background focus-visible:ring-ring/50 h-7 rounded-md border px-1.5 text-xs outline-none focus-visible:ring-3"
				value={table ?? ''}
				onchange={(e) => plain.choose((e.currentTarget as HTMLSelectElement).value)}
			>
				{#each tables as name (name)}
					<option value={name}>{name}</option>
				{/each}
			</select>
		</label>
	{:else if table}
		<span class="font-mono text-xs font-medium">{table}</span>
	{/if}
	<FitItem id="rows-search" steps="truncate:6:96" class="w-56">
		<form class="flex w-full min-w-0 items-center gap-1" role="search" onsubmit={submit}>
			<label class="relative flex flex-1 items-center">
				<span class="sr-only">Search the rows</span>
				<Search class="text-muted-foreground pointer-events-none absolute left-2 size-3.5" />
				<input
					type="search"
					data-dataset-search
					bind:value={draft}
					disabled={!('column' in panes.search)}
					aria-describedby={'why' in panes.search ? 'no-search' : undefined}
					placeholder={'column' in panes.search
						? `Search ${panes.search.column}…`
						: 'Text search needs a full-text index'}
					class="border-input bg-background focus-visible:ring-ring/50 h-7 w-full rounded-md border pr-2 pl-7 text-xs outline-none focus-visible:ring-3 disabled:cursor-not-allowed disabled:opacity-60"
				/>
			</label>
			{#if 'why' in panes.search}
				<span id="no-search" class="sr-only">Text search is not available: {panes.search.why}.</span
				>
			{/if}
		</form>
	</FitItem>
{/snippet}

{#snippet filters()}
	{#if plain.rows.q || plain.rows.near !== null}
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
				label="{node.of === 'graph' ? 'Node' : nodeWord === 'at' ? 'At' : 'Under'} “{node.name}”"
				title="The rows {nodeWord} {node.name}, as the {node.of} counted them"
				clear="Clear the {node.of}’s node"
				onclear={clearSearch}
			/>
		</FitItem>
	{/if}
{/snippet}

{#snippet more()}
	<PanelHelp
		title="How to read the rows"
		items={[
			'Click a column’s name to sort by it, where Lance can order it.',
			'Search finds rows by the words of a column with a full-text index, best first.',
			'Click a row to see it in full in Row, which finds the rows most like it where a vector index is.',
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
				disabled={last >= page.total}
				onclick={() => plain.turn(page.offset + page.limit)}><ChevronRight /></Button
			>
		</nav>
	{/if}
{/snippet}

{#snippet action()}
	<SendAction keys={[]} total={listed.length} from={null} origin="rows" />
{/snippet}

<PanelFrame
	name="Rows"
	scopeLabel="Search"
	{scope}
	filters={plain.rows.q || plain.rows.near !== null || node ? filters : undefined}
	{more}
	{footer}
	{controls}
	{action}
>
	<div class="flex h-full min-h-0 flex-col">
		{#if plain.missing && table}
			<p class="text-muted-foreground border-border border-b px-3 py-1.5 text-xs" role="status">
				This dataset holds no table <span class="font-mono">{plain.missing}</span>: showing
				<span class="font-mono">{table}</span>.
			</p>
		{/if}
		{#if facts && Object.keys(facts.unreadable).length > 0}
			<ul class="text-muted-foreground border-border border-b px-3 py-1.5 text-xs" role="status">
				{#each Object.entries(facts.unreadable) as [name, reason] (name)}
					<li><span class="font-mono">{name}</span> could not be opened: {reason}</li>
				{/each}
			</ul>
		{/if}

		<div class="min-h-0 flex-1 overflow-auto">
			{#if read?.error && !page}
				<p class="text-destructive p-3 text-sm" role="alert">
					The rows could not be read: {failure(read.error)}
				</p>
			{:else if !read}
				<NoTable />
			{:else if !page}
				<p class="text-muted-foreground p-3 text-sm" role="status">Reading the rows…</p>
			{:else}
				{#if read?.error}
					<p class="text-destructive px-3 py-1.5 text-xs" role="alert">{failure(read.error)}</p>
				{/if}
				<table class="w-full border-collapse text-xs">
					<thead>
						<tr
							class="border-border bg-card text-muted-foreground sticky top-0 z-10 border-b text-left"
						>
							{#if plain.rows.q || plain.rows.near !== null}
								<th class="px-3 py-2 font-medium whitespace-nowrap"
									>{plain.rows.q ? 'Score' : 'Distance'}</th
								>
							{/if}
							{#each columns as column (column.name)}
								<th
									class={[
										'px-3 py-2 font-medium whitespace-nowrap',
										numeric(column.kind) && 'text-right',
									]}
									aria-sort={plain.rows.sort === column.name
										? plain.rows.order === 'asc'
											? 'ascending'
											: 'descending'
										: undefined}
								>
									{#if column.sortable && !plain.rows.q && plain.rows.near === null && !node}
										<button
											type="button"
											class="hover:text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1 rounded outline-none focus-visible:ring-2"
											onclick={() => plain.sortBy(column.name)}
											title="Sort by {column.name}"
										>
											{column.name}
											{#if plain.rows.sort === column.name}
												{#if plain.rows.order === 'asc'}
													<ArrowUp class="text-primary size-3" />
												{:else}
													<ArrowDown class="text-primary size-3" />
												{/if}
											{/if}
										</button>
									{:else}
										<span
											title={!column.sortable
												? unsortable(column)
												: node
													? "A node's rows keep the table's order"
													: 'A search or ranking keeps its own order'}>{column.name}</span
										>
									{/if}
									<span class="text-muted-foreground/70 block font-mono text-[10px] font-normal"
										>{column.kind}</span
									>
								</th>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each listed as row (row.rowid)}
							<tr
								class={[
									'border-border/60 hover:bg-muted/60 focus-visible:ring-ring/50 cursor-pointer border-b outline-none focus-visible:ring-2 focus-visible:ring-inset',
									plain.opened?.rowid === row.rowid &&
										'bg-primary/15 [box-shadow:inset_3px_0_0_0_var(--color-primary)]',
								]}
								tabindex="0"
								aria-selected={plain.opened?.rowid === row.rowid}
								onclick={() => open(row.rowid)}
								onkeydown={(e) => {
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										open(row.rowid);
									}
								}}
							>
								{#if plain.rows.q || plain.rows.near !== null}
									<td class="text-muted-foreground px-3 py-1.5 text-right align-top tabular-nums"
										>{page.scores?.[row.at]?.toFixed(3) ?? ''}</td
									>
								{/if}
								{#each columns as column, c (column.name)}
									<td
										class={[
											'px-3 py-1.5 align-top',
											column.kind === 'text' &&
												'max-w-[28rem] min-w-[12rem] [overflow-wrap:anywhere]',
											column.kind !== 'text' && 'whitespace-nowrap',
											numeric(column.kind) && 'text-right tabular-nums',
											(column.kind === 'vector' || column.kind === 'json') &&
												'max-w-[16rem] truncate font-mono text-[11px]',
											(column.kind === 'binary' || column.kind === 'blob') &&
												'text-muted-foreground',
										]}
										title={column.kind === 'vector' || column.kind === 'json'
											? cell(c, row.at)
											: undefined}
									>
										<span class={[column.kind === 'text' && 'line-clamp-2']}>{cell(c, row.at)}</span
										>
									</td>
								{/each}
							</tr>
						{:else}
							<tr>
								<td class="text-muted-foreground px-3 py-3" colspan={columns.length + 1}>
									{plain.rows.q
										? 'No row matches this search.'
										: node
											? 'No row names this node.'
											: 'This table holds no rows.'}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{/if}
		</div>
	</div>
</PanelFrame>
