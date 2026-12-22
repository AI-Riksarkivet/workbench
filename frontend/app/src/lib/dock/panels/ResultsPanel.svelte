<script lang="ts">
	/**
	 * Search and browse one dataset: the search bar (text, semantic, image), its filters and
	 * saved views, and the results as a list, a grid or a table; before any search, the dataset's
	 * documents, a page at a time. Picking a result opens it in the inspector.
	 *
	 * What must survive a remount lives in `explore` (the dock's first invariant); the table's columns,
	 * widths and wrap and the grid's column count are the reader's preferences, kept in this browser.
	 */
	import { CELL, HEAD_CELL, rowLook, TABLE } from '#lib/dock/table-look.ts';
	import DownloadCsv from '#lib/dock/DownloadCsv.svelte';
	import { csvName, download } from '#lib/csv.ts';
	import Facts from '#lib/explore/components/facts.svelte';
	import ListSkeleton from '#lib/explore/components/list-skeleton.svelte';
	import { HitTableView } from '#lib/explore/hit-table.svelte.ts';
	import { listedCsv, type ListedColumn } from '#lib/explore/listed-csv.ts';
	import * as Empty from '@ui-kit/core/empty';
	import RowPreview from '#lib/explore/components/row-preview.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { nothingListed } from '#lib/explore/pane-capabilities.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import { counted, range, selectionListed, type FooterFields } from '#lib/dock/panel-footer.ts';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { itemName } from '#lib/item-name.ts';
	import { namesByKey, selectionKeys, SEND_TASK_CAP } from '#lib/explore/send.ts';
	import {
		Download,
		ChevronLeft,
		ChevronRight,
		LayoutGrid,
		ListFilter,
		List as ListIcon,
		Minus,
		Plus,
		SearchX,
		Table as TableIcon,
	} from '@lucide/svelte';
	import { untrack } from 'svelte';
	import { activeView, Rows, type Document, type Hit } from '@workbench/explorer-api';
	import { Button } from '@ui-kit/core';
	import { Switch } from '@ui-kit/core/switch';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import { filterPills, withoutPills, type ActiveFilter } from '#lib/explore/filter-pills.ts';
	import DocTile from '#lib/explore/components/doc-tile.svelte';
	import HitCard from '#lib/explore/components/hit-card.svelte';
	import HitList from '#lib/explore/components/hit-list.svelte';
	import HitTable from '#lib/explore/components/hit-table.svelte';
	import { documentColumns, fieldColumnKey, hitColumns } from '#lib/explore/columns.ts';
	import SavedViews from '#lib/explore/components/saved-views.svelte';
	import SearchBar from '#lib/explore/components/search-bar.svelte';
	import FilterPopover from '#lib/explore/components/filter-popover.svelte';
	import HelpPopover from '#lib/explore/components/help-popover.svelte';
	import SearchSettings from '#lib/explore/components/search-settings.svelte';
	import { EXAMPLES, SearchDials } from '#lib/explore/search-dials.svelte.ts';
	import ColumnsMenu from '#lib/explore/components/columns-menu.svelte';
	import { explore, PAGE_STEP, PER_PAGE } from '#lib/explore/explore.svelte.ts';
	import {
		loadCols,
		loadTablePrefs,
		persistCols,
		persistTablePrefs,
	} from '#lib/explore/table-columns.ts';
	import { fmtTime, hitKey, makeHighlighter, queryTerms } from '#lib/explore/utils.ts';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';

	const ds = activeView();
	/** A dataset that declares no search is browsed only: no search bar is offered for it. */
	const searchable = ds.searchModes.length > 0;
	/** A dataset whose items are its rows (a corpus of texts, no document) is browsed by its rows, as hits, a page at a
	 *  time, and they are sent to a project from there. */
	const itemsAreRows = ds.itemsAreRows;

	// What the results list shows: the search's hits, or while browsing a dataset of rows, a page of its rows.
	const browseRows = $derived(explore.browsing && itemsAreRows ? explore.rows() : null);
	const answer = $derived(browseRows ? (browseRows.current?.rows ?? Rows.empty()) : explore.hits);
	/** The rows the list, the grid and the table show: every row of the answer, each built once from its columns. */
	const hits = $derived(answer.objects());
	/** Browsing documents (a dataset whose items are documents' parts), not rows. */
	const browsingDocuments = $derived(explore.browsing && !itemsAreRows);
	const active = $derived(explore.active);
	const activeKey = $derived(active ? hitKey(active) : null);
	const gridHighlight = $derived(makeHighlighter(queryTerms(explore.spec.q)));
	const docCount = $derived(new Set(answer.texts(ds.docKeyField)).size);

	// The search's dials, which its row, Settings and Help share; taken again from the search whenever it is replaced
	// from outside (a saved search applied, a link: `explore.adopt`), never from the search's own echo.
	const dials = new SearchDials(untrack(() => explore.spec));
	/** How far each item of the panel's lines has given way: the More menu draws the stepper it folded. */
	const fit = new FitState();
	/** What narrows the list: the search's pills and the atlas selection shown as the results. */
	const activeFilters = $derived.by<ActiveFilter[]>(() => {
		const out: ActiveFilter[] = searchable
			? filterPills(explore.spec, ds).map((pill) => ({
					id: pill.id,
					label: `${pill.label}: ${pill.value}`,
					clear: `Remove ${pill.label} filter`,
					onclear: () => void explore.runSearch(pill.without(explore.spec)),
				}))
			: [];
		if (explore.mapSelection)
			out.push({
				id: 'atlas',
				label:
					explore.mapSelection.of === 'graph'
						? `Graph: ${explore.mapSelection.what}`
						: `Atlas: ${counted(explore.mapSelection.points, 'point')} selected`,
				clear: `Clear the ${explore.mapSelection.of} selection`,
				onclear: () => explore.dismissMapSelection(),
			});
		return out;
	});
	const imageSpace = ds.vectorSpaces.find((s) => s.encoder === 'image')?.key ?? null;
	let adopted = untrack(() => explore.adopt);
	$effect(() => {
		if (explore.adopt !== adopted) {
			adopted = explore.adopt;
			untrack(() => dials.adopt(explore.spec));
		}
	});
	function submit(): void {
		const next = dials.build(explore.spec, imageSpace);
		explore.spec = next;
		void explore.runSearch(next);
	}

	// Send to project: the rows the search answered, or the atlas selection shown as rows (all of it, listed or not), or
	// while browsing a dataset of rows, the page listed; documents browsed are not items.
	const sendable = $derived(!explore.browsing || browseRows !== null);
	const sendKeys = $derived(selectionKeys(hits, (h) => ds.keyPath(h)));
	const sendNames = $derived(
		namesByKey(
			hits,
			(h) => ds.keyPath(h),
			(h) => itemName(ds, h),
		),
	);
	const sendTotal = $derived(explore.mapSelection?.points ?? hits.length);
	const hasFilters = $derived(searchable || explore.mapSelection !== null);
	/** The atlas selection's rows are being read, or could not be: what is listed is not the selection yet. */
	const selectionBusy = $derived(
		explore.mapSelection === null
			? null
			: explore.loadingHits
				? 'The selection’s rows are still being read.'
				: explore.error && hits.length === 0
					? 'The selection’s rows could not be read.'
					: null,
	);
	const documents = $derived(browsingDocuments ? explore.documents() : null);
	const docs = $derived(documents?.current?.rows.objects() ?? []);
	const docsTotal = $derived(
		(browseRows ? browseRows.current?.total : documents?.current?.total) ?? 0,
	);
	const docsTotalPages = $derived(Math.max(1, Math.ceil(docsTotal / PER_PAGE)));
	const activeDocId = $derived(active ? ds.docId(active) : null);
	/** What is listed a page at a time: the documents or rows browsed. */
	const paged = $derived(explore.browsing && (browseRows !== null || documents !== null));
	const pageRead = $derived(browseRows ?? documents);

	/** What the footer says of what is listed. */
	const footerFields = $derived.by((): FooterFields => {
		if (listedHits.length < hits.length)
			return {
				shown: `${listedHits.length.toLocaleString()} of ${counted(hits.length, 'row')} listed`,
				cut: {
					text: 'Narrowed in the table',
					detail: 'The fields under the table’s heads keep these of the rows the search answered.',
				},
			};
		if (paged) {
			if (!pageRead?.current) return { shown: null };
			const first = (explore.docsPage - 1) * PER_PAGE + 1;
			const listed = browseRows ? hits.length : docs.length;
			return {
				shown: range(
					listed > 0 ? first : 0,
					first + listed - 1,
					docsTotal,
					browseRows ? 'rows' : 'documents',
				),
				ms: pageRead.ms,
			};
		}
		if (explore.loadingHits)
			return { shown: explore.mapSelection ? 'Reading the selection…' : 'Searching…' };
		if (explore.error && hits.length === 0) return { shown: null };
		if (explore.mapSelection) {
			return {
				shown: `${counted(hits.length, 'row')} of the ${explore.mapSelection.of} selection`,
				cut: explore.mapSelection.cut
					? {
							text: 'Some rows may be missing',
							detail: `Not all were found: ${explore.mapSelection.cut}.`,
						}
					: selectionListed(hits.length, explore.mapSelection.points, SEND_TASK_CAP),
				ms: explore.hitsMs,
			};
		}
		return {
			shown: `${counted(hits.length, 'result')} in ${counted(docCount, 'document')}`,
			cut:
				hits.length > 0 && !explore.allLoaded
					? {
							text: `The first ${counted(hits.length, 'hit')}`,
							detail: `The search answered as many hits as it asked for, so more may match: Show ${PAGE_STEP} more asks for more.`,
						}
					: null,
			ms: explore.hitsMs,
		};
	});

	// ── Table preferences, kept in this browser ──
	const META_KEYS = ds.metadataFields.map((m) => fieldColumnKey(m.field));
	const TABLE_COL_KEYS = hitColumns(ds).map((c) => c.key);
	const DEFAULT_TABLE_COLS = [
		...(ds.isPlayable ? ['play'] : []),
		'thumbnail',
		'score',
		...META_KEYS,
		...(ds.hasTime ? ['start', 'end', 'duration'] : []),
		...(ds.bodyField ? ['text'] : []),
		...(ds.captionField ? ['caption'] : []),
	];
	const TABLE_PREFS_KEY = 'workbench-results-table-v2';
	const initialTablePrefs = loadTablePrefs({
		storageKey: TABLE_PREFS_KEY,
		allKeys: TABLE_COL_KEYS,
		defaults: DEFAULT_TABLE_COLS,
	});
	let tableCols = $state<string[]>(initialTablePrefs.cols);
	let tableWidths = $state<Record<string, number>>(initialTablePrefs.widths);
	let tableWrap = $state<boolean>(initialTablePrefs.wrap);

	function persistTable(): void {
		persistTablePrefs(
			TABLE_PREFS_KEY,
			{ cols: tableCols, widths: tableWidths, wrap: tableWrap },
			TABLE_COL_KEYS,
		);
	}
	function setColWidth(key: string, width: number | null): void {
		tableWidths =
			width === null
				? Object.fromEntries(Object.entries(tableWidths).filter(([k]) => k !== key))
				: { ...tableWidths, [key]: width };
		persistTable();
	}
	function setTableWrap(wrap: boolean): void {
		tableWrap = wrap;
		persistTable();
	}
	/** The results table's columns a reader can choose; a dataset whose media does not play has no clip. */
	const offeredHitColumns = hitColumns(ds).filter((c) => c.key !== 'play' || ds.isPlayable);
	/** The table's own order and filters: what it lists of the hits is what the footer counts and the file holds. */
	const table = new HitTableView();
	const shownHitColumns = $derived(offeredHitColumns.filter((c) => tableCols.includes(c.key)));
	const listedHits = $derived(
		explore.layout === 'table' ? table.listed(hits, shownHitColumns, offeredHitColumns) : hits,
	);
	function toggleCol(key: string): void {
		tableCols = tableCols.includes(key) ? tableCols.filter((k) => k !== key) : [...tableCols, key];
		persistTable();
	}

	// The browse table's own columns: documents carry fewer fields than hits.
	const DOC_COLUMNS = documentColumns(ds);
	const DOC_COLS_KEY = 'workbench-browse-table-v2';
	let docTableCols = $state<string[]>(
		loadCols(
			DOC_COLS_KEY,
			DOC_COLUMNS.map((c) => c.key),
		),
	);
	function toggleDocCol(key: string): void {
		docTableCols = docTableCols.includes(key)
			? docTableCols.filter((k) => k !== key)
			: [...docTableCols, key];
		persistCols(DOC_COLS_KEY, docTableCols);
	}

	const GRID_KEY = 'workbench-results-grid-cols';
	const DEFAULT_GRID_COLS = 3;
	/** The reader's count, else three columns. */
	function loadGridCols(): number {
		try {
			const stored = localStorage.getItem(GRID_KEY);
			return stored
				? Math.max(1, Math.min(6, Number(stored) || DEFAULT_GRID_COLS))
				: DEFAULT_GRID_COLS;
		} catch {
			return DEFAULT_GRID_COLS;
		}
	}
	let gridCols = $state<number>(loadGridCols());
	function setGridCols(n: number): void {
		gridCols = n;
		try {
			localStorage.setItem(GRID_KEY, String(n));
		} catch {
			// A browser that keeps no site storage keeps the count for this panel's life.
		}
	}

	/** The columns that hold a picture or a button and no value to write. */
	const DRAWN = ['play', 'thumbnail'];
	/** What Results lists as a file: the rows as they stand on the panel, under the columns its table shows. */
	$effect(() =>
		pageActions.offer(() => [
			{
				key: 'csv',
				title: 'Download CSV',
				icon: Download,
				unavailable:
					(browsingDocuments ? docs.length : listedHits.length) === 0
						? 'no row is listed'
						: undefined,
				run: () => {
					const { name, text } = csv();
					download(document, name, text);
				},
			},
		]),
	);
	function csv(): { name: string; text: string } {
		const columns: ListedColumn[] = browsingDocuments
			? DOC_COLUMNS.filter((c) => docTableCols.includes(c.key)).map((c) => ({ ...c, text: c.get }))
			: shownHitColumns
					.filter((c) => !DRAWN.includes(c.key))
					.map((c) => ({ ...c, text: c.render }));
		const kept = columns.filter((c) => !('key' in c && DRAWN.includes(String(c.key))));
		const rows = browsingDocuments ? docs : listedHits;
		const first = paged ? (explore.docsPage - 1) * PER_PAGE + 1 : 1;
		return {
			name: csvName(
				ds.id,
				browsingDocuments
					? (ds.descriptor.declared.document?.table ?? 'documents')
					: (ds.descriptor.declared.search?.row_table ?? 'rows'),
				...(browsingDocuments || ds.rowTableVersion === null ? [] : [`v${ds.rowTableVersion}`]),
				`${browsingDocuments ? 'documents' : 'rows'} ${first}-${first + rows.length - 1}`,
			),
			text: listedCsv(rows, kept),
		};
	}

	/** Open `hit`: the inspector shows it. */
	function open(hit: Hit): void {
		explore.active = hit;
		dockControl.inspect();
	}

	/** Open a browsed document from its start: the inspector shows it. */
	function openDocument(doc: Document): void {
		explore.openDocument(doc);
		dockControl.inspect();
	}

	const message = (err: unknown): string =>
		typeof err === 'object' && err !== null && 'detail' in err
			? String((err as { detail: unknown }).detail)
			: err instanceof Error
				? err.message
				: String(err);
</script>

{#snippet scope()}
	{#if searchable}
		<SearchBar {dials} onsubmit={submit} />
	{:else}
		<p class="text-muted-foreground text-xs">
			This dataset declares no search; its documents are listed below.
		</p>
	{/if}
{/snippet}

{#snippet filters()}
	{#if searchable}
		<FilterPopover
			bind:spec={explore.spec}
			onchange={submit}
			active={activeFilters}
			onclearall={() => void explore.runSearch(withoutPills(explore.spec))}
		/>
	{/if}
	<!-- Each chip truncates, then folds into the Filters count when the line has no room for it. -->
	{#each activeFilters as filter (filter.id)}
		<FitItem id="chip-{filter.id}" steps={searchable ? 'truncate:5:72,more:7' : 'truncate:5:72'}>
			<FilterChip
				label={filter.label}
				title={filter.label}
				clear={filter.clear}
				onclear={filter.onclear}
			/>
		</FitItem>
	{/each}
{/snippet}

{#snippet layoutButton(layout: 'list' | 'grid' | 'table', word: string, title: string)}
	<FitTip tip={title}>
		{#snippet control(props)}
			<Button
				{...props}
				variant={explore.layout === layout ? 'secondary' : 'ghost'}
				size="xs"
				aria-label={word}
				aria-pressed={explore.layout === layout}
				onclick={() => (explore.layout = layout)}
			>
				{#if layout === 'list'}<ListIcon />{:else if layout === 'grid'}<LayoutGrid
					/>{:else}<TableIcon />{/if}<span data-fit-word>{word}</span>
			</Button>
		{/snippet}
	</FitTip>
{/snippet}

{#snippet perRow()}
	<!-- A stepper: its word is the group's, and each step names what it does. -->
	<div class="flex items-center gap-1" role="group" aria-label="Per row">
		<span class="text-muted-foreground">Per row</span>
		<Button
			variant="ghost"
			size="icon-xs"
			disabled={gridCols <= 1}
			title="Fewer columns"
			aria-label="Fewer grid columns"
			onclick={() => setGridCols(Math.max(1, gridCols - 1))}
		>
			<Minus />
		</Button>
		<span class="w-4 text-center font-mono text-xs">{gridCols}</span>
		<Button
			variant="ghost"
			size="icon-xs"
			disabled={gridCols >= 6}
			title="More columns"
			aria-label="More grid columns"
			onclick={() => setGridCols(Math.min(6, gridCols + 1))}
		>
			<Plus />
		</Button>
	</div>
{/snippet}

{#snippet modes()}
	<FitItem id="results-layout" steps="icon:1">
		<div class="flex items-center gap-0.5" role="group" aria-label="Results layout">
			{@render layoutButton('list', 'List', 'List')}
			{@render layoutButton('grid', 'Grid', 'Grid')}
			{@render layoutButton('table', 'Table', "Table: each column's value per row")}
		</div>
	</FitItem>
	{#if explore.layout === 'grid'}
		<FitItem id="results-per-row" steps="more:2">{@render perRow()}</FitItem>
	{:else if explore.layout === 'table' && browsingDocuments}
		<FitItem id="results-columns" steps="icon:1">
			<ColumnsMenu columns={DOC_COLUMNS} shown={docTableCols} ontoggle={toggleDocCol} />
		</FitItem>
	{:else if explore.layout === 'table'}
		<FitItem id="results-columns" steps="icon:1">
			<ColumnsMenu columns={offeredHitColumns} shown={tableCols} ontoggle={toggleCol}>
				<label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 select-none">
					<Switch
						bind:checked={() => tableWrap, setTableWrap}
						aria-label="Wrap text in the text columns"
					/>
					<span>Wrap text</span>
				</label>
			</ColumnsMenu>
		</FitItem>
		<FitItem id="results-narrow" steps="icon:2">
			<FitTip tip="Narrow the rows listed by a column">
				{#snippet control(props)}
					<Button
						{...props}
						variant="ghost"
						size="xs"
						aria-label="Narrow"
						aria-pressed={table.filtering}
						onclick={() => table.toggleFilters()}
					>
						<ListFilter /><span data-fit-word>Narrow</span>
					</Button>
				{/snippet}
			</FitTip>
		</FitItem>
	{/if}
{/snippet}

{#snippet more()}
	{#if explore.layout === 'grid' && fit.stage('results-per-row') > 0}
		<div class="px-2 py-1">{@render perRow()}</div>
	{/if}
	<DownloadCsv count={browsingDocuments ? docs.length : listedHits.length} file={csv} />
	{#if searchable}
		<SavedViews spec={explore.spec} onapply={(next) => explore.apply(next)} />
		<SearchSettings
			bind:resultN={dials.resultN}
			bind:rerank={dials.rerank}
			bind:rerankN={dials.rerankN}
			bind:weightPct={dials.weightPct}
			bind:style={dials.style}
			bind:sceneMethod={dials.sceneMethod}
			kind={dials.kind}
		/>
		<HelpPopover
			examples={EXAMPLES}
			summary={dials.summary}
			onpick={(key, example) => dials.pick(key, example)}
		/>
	{:else}
		<PanelHelp
			title="How to browse"
			items={[
				'The dataset’s documents are listed a page at a time; open one to play it in the Player.',
				'List, Grid and Table show the same documents; the table’s columns are yours to choose.',
			]}
		/>
	{/if}
{/snippet}

{#snippet controls()}
	{#if paged && docsTotalPages > 1}
		<nav class="flex items-center gap-0.5" aria-label={browseRows ? 'Row pages' : 'Document pages'}>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Previous page"
				disabled={explore.docsPage <= 1}
				onclick={() => (explore.docsPage = Math.max(1, explore.docsPage - 1))}
			>
				<ChevronLeft />
			</Button>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Next page"
				disabled={explore.docsPage >= docsTotalPages}
				onclick={() => (explore.docsPage = Math.min(docsTotalPages, explore.docsPage + 1))}
			>
				<ChevronRight />
			</Button>
		</nav>
	{:else if !explore.browsing && !explore.mapSelection && hits.length > 0 && !explore.allLoaded}
		<Button
			variant="ghost"
			size="xs"
			disabled={explore.loadingMore}
			onclick={() => void explore.loadMore()}
		>
			{explore.loadingMore ? 'Loading…' : `Show ${PAGE_STEP} more`}
		</Button>
	{/if}
{/snippet}

{#snippet action()}
	<SendAction
		keys={sendKeys}
		names={sendNames}
		total={sendable ? sendTotal : 0}
		from={{ dataset: ds.id, version: ds.rowTableVersion, mediaKind: ds.mediaKind }}
		origin={explore.mapSelection ? explore.mapSelection.of : browseRows ? 'rows' : 'search'}
		empty={nothingListed(searchable)}
		busy={selectionBusy}
	/>
{/snippet}

<!-- A container: the controls fit the PANEL's width, which the dock changes independently of the
     window's (CSS container queries, `@lg` and up). -->
<PanelFrame
	{fit}
	name="Results"
	scopeLabel={searchable ? 'Search' : 'Scope'}
	scopeRow={searchable}
	{scope}
	filters={hasFilters ? filters : undefined}
	{modes}
	{more}
	footer={footerFields}
	{controls}
	{action}
>
	<div class="@container h-full min-h-0">
		{#if explore.error && hits.length > 0}
			<p class="text-destructive border-border border-b px-3 py-1.5 text-xs" role="alert">
				{explore.error}
			</p>
		{/if}
		{#if browsingDocuments}
			{#if documents?.error && !documents.current && isVersionGone(documents.error)}
				<VersionGoneNote />
			{:else if documents?.error && !documents.current}
				<div class="flex flex-col items-center gap-2 px-6 py-8 text-center text-sm">
					<p class="text-destructive" role="alert">
						The documents could not be read: {message(documents.error)}
					</p>
					<Button variant="outline" size="sm" onclick={() => void documents?.refresh()}>
						Try again
					</Button>
				</div>
			{:else if !documents?.current}
				<ListSkeleton layout={explore.layout} perRow={gridCols} label="Reading the documents…" />
			{:else if docs.length === 0}
				<p class="text-muted-foreground px-6 py-8 text-center text-sm">
					This dataset has no documents to browse.{searchable ? ' Search it instead.' : ''}
				</p>
			{:else if explore.layout === 'grid'}
				<ul
					class="grid gap-3 p-3"
					style:grid-template-columns="repeat({gridCols}, minmax(0, 1fr))"
					aria-label="Documents"
				>
					{#each docs as doc (ds.docId(doc))}
						<li>
							<DocTile
								{doc}
								active={activeDocId === ds.docId(doc)}
								onclick={() => openDocument(doc)}
							/>
						</li>
					{/each}
				</ul>
			{:else if explore.layout === 'table'}
				{@const docCols = DOC_COLUMNS.filter((c) => docTableCols.includes(c.key))}
				<table class={TABLE} aria-label="Documents">
					<thead>
						<tr>
							{#each docCols as c (c.key)}
								<th class={HEAD_CELL}
									><span class={[c.key === 'thumbnail' && 'sr-only']}>{c.label}</span></th
								>
							{/each}
							<th class={HEAD_CELL}><span class="sr-only">Open</span></th>
						</tr>
					</thead>
					<tbody>
						{#each docs as doc (ds.docId(doc))}
							{@const id = ds.docId(doc)}
							<!-- The row's button is what the keyboard opens it by; a click anywhere on it is a convenience. -->
							<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
							<tr class={rowLook(activeDocId === id)} onclick={() => openDocument(doc)}>
								{#each docCols as c (c.key)}
									{#if c.key === 'thumbnail'}
										<td class={[CELL, 'w-px']}>
											<RowPreview
												row={doc}
												class="bg-muted h-8 w-12 max-w-none object-cover object-top"
											/>
										</td>
									{:else}
										<td class={[CELL, 'max-w-[28rem] truncate']} title={c.get(doc)}>
											{c.get(doc)}
										</td>
									{/if}
								{/each}
								<td class={[CELL, 'text-right']}>
									<Button
										variant="ghost"
										size="xs"
										class="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
										aria-label={`Open ${ds.title(doc)}`}
										onclick={(e: MouseEvent) => {
											e.stopPropagation();
											openDocument(doc);
										}}
									>
										Open
									</Button>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			{:else}
				<ul aria-label="Documents">
					{#each docs as doc (ds.docId(doc))}
						{@const facts = ds.metadata(doc).filter((m) => m.value !== ds.title(doc))}
						{@const length = ds.duration(doc)}
						{@const isOpen = activeDocId === ds.docId(doc)}
						<li class="border-border border-b">
							<button
								type="button"
								onclick={() => openDocument(doc)}
								aria-pressed={isOpen}
								class={[
									'hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-3 px-3 py-2 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 focus-visible:ring-inset',
									isOpen && 'bg-secondary shadow-[inset_2px_0_0_0_var(--primary)]',
								]}
							>
								<RowPreview
									row={doc}
									class="bg-muted h-12 w-[72px] shrink-0 object-cover object-top"
								/>
								<span class="flex min-w-0 flex-1 flex-col gap-1">
									<span class="truncate text-sm">{ds.title(doc)}</span>
									<Facts {facts} span={length === null ? null : fmtTime(length)} />
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		{:else if browseRows && browseRows.error && !browseRows.current && isVersionGone(browseRows.error)}
			<VersionGoneNote />
		{:else if browseRows && browseRows.error && !browseRows.current}
			<div class="flex flex-col items-center gap-2 px-6 py-8 text-center text-sm">
				<p class="text-destructive" role="alert">
					The rows could not be read: {message(browseRows.error)}
				</p>
				<Button variant="outline" size="sm" onclick={() => void browseRows?.refresh()}>
					Try again
				</Button>
			</div>
		{:else if browseRows && !browseRows.current}
			<ListSkeleton layout={explore.layout} perRow={gridCols} label="Reading the rows…" />
		{:else if browseRows && hits.length === 0}
			<p class="text-muted-foreground px-6 py-8 text-center text-sm">
				This dataset has no rows to browse.
			</p>
		{:else if explore.loadingHits}
			<ListSkeleton
				layout={explore.layout}
				perRow={gridCols}
				label={explore.mapSelection ? 'Reading the selection…' : 'Searching…'}
			/>
		{:else if explore.error && hits.length === 0 && isVersionGone(explore.failure)}
			<VersionGoneNote />
		{:else if explore.error && hits.length === 0}
			<div class="flex flex-col items-center gap-2 px-6 py-8 text-center text-sm">
				<p class="text-destructive" role="alert">Search failed: {explore.error}</p>
				<Button variant="outline" size="sm" onclick={() => void explore.refresh()}>Try again</Button
				>
			</div>
		{:else if hits.length === 0}
			<Empty.Root size="sm" class="h-full">
				<Empty.Header>
					<Empty.Media variant="icon"><SearchX /></Empty.Media>
					<Empty.Title>No hits</Empty.Title>
					<Empty.Description>
						Try matching by meaning (Semantic), or a fuzzy style in More, Search settings.
					</Empty.Description>
				</Empty.Header>
			</Empty.Root>
		{:else if explore.layout === 'grid'}
			<ul
				class="grid gap-3 p-3"
				style:grid-template-columns="repeat({gridCols}, minmax(0, 1fr))"
				aria-label="Search results"
			>
				{#each hits as hit (hitKey(hit))}
					<li>
						<HitCard
							{hit}
							query={explore.spec.q}
							highlight={gridHighlight}
							active={activeKey === hitKey(hit)}
							layout="tile"
							onclick={() => open(hit)}
						/>
					</li>
				{/each}
			</ul>
		{:else if explore.layout === 'table'}
			<HitTable
				{hits}
				{active}
				visible={tableCols}
				widths={tableWidths}
				wrap={tableWrap}
				onwidthchange={setColWidth}
				{table}
				query={explore.spec.q}
				onselect={(hit) => open(hit)}
			/>
		{:else}
			<HitList {hits} query={explore.spec.q} {active} onselect={(hit) => open(hit)} />
		{/if}
	</div>
</PanelFrame>
