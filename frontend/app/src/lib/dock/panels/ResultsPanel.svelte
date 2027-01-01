<script lang="ts">
	/**
	 * Search and browse one dataset: the search bar (text, semantic, image), its filters and
	 * saved views, and the results as a list, a grid or a table; with no search, the rows its filters
	 * find, or with none of those its documents, a page at a time. Picking a result opens it in the inspector.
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
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import {
		range,
		rangeOfMore,
		bothCuts,
		meeting,
		selectionListed,
		UNCOUNTED,
		type FooterFields,
	} from '#lib/dock/panel-footer.ts';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { itemName, itemTitle } from '#lib/item-name.ts';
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
	import { activeTable } from '@workbench/explorer-api/descriptor';
	import { activeView, type Document, type Hit } from '@workbench/explorer-api';
	import { Button } from '@ui-kit/core';
	import { Switch } from '@ui-kit/core/switch';
	import { isPlainClick } from '@ui-kit/core/utils';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import DocTile from '#lib/explore/components/doc-tile.svelte';
	import HitCard from '#lib/explore/components/hit-card.svelte';
	import HitList from '#lib/explore/components/hit-list.svelte';
	import HitTable from '#lib/explore/components/hit-table.svelte';
	import {
		documentColumns,
		hitColumns,
		standingHitColumns,
		standingIn,
		telling,
	} from '#lib/explore/columns.ts';
	import SavedViews from '#lib/explore/components/saved-views.svelte';
	import SearchBar from '#lib/explore/components/search-bar.svelte';
	import ItemFilters from '#lib/explore/filters/ItemFilters.svelte';
	import { itemsTable } from '#lib/explore/filters/item-columns.ts';
	import HelpPopover from '#lib/explore/components/help-popover.svelte';
	import SearchSettings from '#lib/explore/components/search-settings.svelte';
	import { EXAMPLES, SearchDials } from '#lib/explore/search-dials.svelte.ts';
	import ColumnsMenu from '#lib/explore/components/columns-menu.svelte';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
	import { atlasMatches } from '#lib/api/atlas.api.ts';
	import { explore, PAGE_STEP, PER_PAGE } from '#lib/explore/explore.svelte.ts';
	import { heldWords } from '#lib/explore/utils.ts';
	import { noHitsOf, noRowsOf } from '#lib/explore/nothing-found.ts';
	import { serviceHealth } from '#lib/explore/service-health.svelte.ts';
	import { TableColumns } from '#lib/explore/table-columns.svelte.ts';
	import { fmtTime, hitKey, makeHighlighter, queryTerms } from '#lib/explore/utils.ts';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { failureText, refusesRequest, statusOf } from '#lib/failure.ts';
	import { counted, asSentence } from '#lib/words.ts';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';

	const ds = activeView();
	/** A dataset that declares no search, or none its tables hold, is browsed only: no search bar is offered for it. */
	const searchable = ds.searchModes.length > 0;
	const unsearched = ds.whyWithout('search.fts', 'vectors.');
	/** Whether the dataset's items stand in a table, whose columns filter them. */
	const filterable = itemsTable(ds, activeTable()) !== null;

	// What the results list shows: the search's hits, or a page of the rows browsed: those of a dataset whose items are
	// its rows (a corpus of texts, no document), or of any those its filters find.
	const browseRows = $derived(explore.pagingRows ? explore.rows() : null);
	const answer = $derived(explore.listed);
	/** The rows the list, the grid and the table show: every row of the answer, each built once from its columns. */
	const hits = $derived(answer.objects());
	/** Browsing documents (a dataset whose items are documents' parts), not rows. */
	const browsingDocuments = $derived(explore.browsing && !explore.pagingRows);
	const active = $derived(explore.active);
	const activeKey = $derived(active ? hitKey(active) : null);
	const gridHighlight = $derived(makeHighlighter(queryTerms(explore.spec.q)));
	const docCount = $derived(new Set(answer.texts(ds.docKeyField)).size);

	// The search's dials, which its row, Settings and Help share; taken again from the search whenever it is replaced
	// from outside (a saved search applied, a link: `explore.adopt`), never from the search's own echo.
	const dials = new SearchDials(untrack(() => explore.spec));
	const examples = Object.fromEntries(
		Object.entries(EXAMPLES).filter(([key]) => key !== 'phrase' || ds.findsPhrases),
	);
	/** How far each item of the panel's lines has given way: the More menu draws the stepper it folded. */
	const fit = new FitState();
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
		dials.refusedFile = null;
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
	/** The table the rows listed are of, and its version: a selection's are the default search's; a search's, or those
	 *  browsed, the one's the page is on. */
	const from = $derived(ds.readFrom(itemsTable(ds, explore.mapSelection ? null : activeTable())));
	/** What is listed a page at a time: the documents or rows browsed. */
	const paged = $derived(browseRows !== null || documents !== null);
	const pageRead = $derived(browseRows ?? documents);
	$effect(() => {
		const failed = pageRead?.error;
		if (failed) untrack(() => explore.letGoOfRefused(failed));
	});

	/** Every item holding any of several words, which the map lights and the results are the best of: the map's own read. */
	const every = $derived.by(() => {
		const space = crossFilter.spaceOf(ds);
		const ofItems = ds.atlasSpace(space)?.table === itemsTable(ds, activeTable());
		const asked = ofItems && heldWords(explore.spec) !== null ? explore.matchOn(space) : null;
		return asked && atlasMatches(asked);
	});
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
			const [from, to] = [listed > 0 ? first : 0, first + listed - 1];
			const things = !browseRows
				? 'documents'
				: explore.filters.length > 0
					? 'matching rows'
					: 'rows';
			const uncounted = browseRows?.current?.counted === false;
			return {
				shown: uncounted ? rangeOfMore(from, to, things) : range(from, to, docsTotal, things),
				cut: uncounted ? UNCOUNTED : null,
				ms: pageRead.ms,
			};
		}
		if (explore.loadingHits)
			return { shown: explore.mapSelection ? 'Reading the selection…' : 'Searching…' };
		if (explore.error && hits.length === 0) return { shown: null };
		if (explore.mapSelection) {
			const { of, points, found, cut } = explore.mapSelection;
			return {
				shown:
					points < found
						? meeting(explore.mapSelection)
						: `${counted(points, 'row')} of the ${of === 'query' ? 'query' : `${of === 'atlas' ? 'map' : of} selection`}`,
				cut: bothCuts(cut, selectionListed(hits.length, points, SEND_TASK_CAP)),
				ms: explore.hitsMs,
			};
		}
		const best = every?.current?.matched ?? 0;
		if (best > hits.length)
			return {
				shown: `The best ${hits.length.toLocaleString()} of ${best.toLocaleString()}`,
				notes: [
					`${counted(best, 'item')} ${heldWords(explore.spec)}: the map lights them all, and these match best.`,
				],
				ms: explore.hitsMs,
			};
		return {
			shown: `${counted(hits.length, 'result')}${hits.length === 0 ? '' : ` in ${counted(docCount, 'document')}`}`,
			cut:
				hits.length > 0 && !explore.allLoaded
					? {
							text: `The first ${counted(hits.length, 'result')}`,
							detail: `The search answered as many results as it asked for, so more may match: Show ${PAGE_STEP} more asks for more.`,
						}
					: null,
			ms: explore.hitsMs,
		};
	});

	/** What is said where nothing is listed. */
	const nothing = $derived(
		explore.mapSelection
			? noRowsOf(explore.mapSelection)
			: noHitsOf(explore.spec, {
					meaning: ds.hasMode('semantic') && serviceHealth.canEmbed,
					narrowed: explore.filters.length > 0,
					untitled: ds.leavesTitlesOut,
				}),
	);

	const hitCols = new TableColumns(
		'workbench-results-table-v3',
		hitColumns(ds),
		standingHitColumns(ds),
	);
	const docCols = new TableColumns('workbench-browse-table-v3', documentColumns(ds));
	/** The table's own order and filters: what it lists of the hits is what the footer counts and the file holds. */
	const table = new HitTableView();
	const listedHits = $derived(
		explore.layout === 'table' ? table.listed(hits, hitCols.shown, hitCols.offered) : hits,
	);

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
			? docCols.shown.map((c) => ({ ...c, text: c.get }))
			: standingIn(hitCols, hits)
					.filter((c) => !DRAWN.includes(c.key))
					.map((c) => ({ ...c, text: c.render }));
		const kept = columns.filter((c) => !('key' in c && DRAWN.includes(String(c.key))));
		const rows = browsingDocuments ? docs : listedHits;
		const first = paged ? (explore.docsPage - 1) * PER_PAGE + 1 : 1;
		const { table, version } = from;
		return {
			name: csvName(
				ds.id,
				browsingDocuments
					? (ds.descriptor.declared.document?.table ?? 'documents')
					: (table ?? 'rows'),
				...(browsingDocuments || version === null ? [] : [`v${version}`]),
				...(explore.filters.length > 0 && !browsingDocuments ? ['filtered'] : []),
				`${browsingDocuments ? 'documents' : 'rows'} ${first}-${first + rows.length - 1}`,
			),
			text: listedCsv(rows, kept),
		};
	}

	const open = (hit: Hit): void => explore.openItem(hit);
	const openDocument = (doc: Document): void => explore.openDocument(doc);
</script>

{#snippet scope()}
	{#if searchable}
		<SearchBar {dials} onsubmit={submit} />
	{:else}
		<FitItem id="results-unsearched" steps="truncate:6:48">
			<p
				class="text-muted-foreground truncate"
				title={unsearched === null
					? 'This dataset’s description names nothing to search'
					: asSentence(unsearched)}
			>
				Not searchable
			</p>
		</FitItem>
	{/if}
{/snippet}

{#snippet filters()}
	<ItemFilters on="results" />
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
			<ColumnsMenu
				columns={docCols.offered}
				shown={docCols.shownKeys}
				ontoggle={(key) => docCols.toggle(key)}
			/>
		</FitItem>
	{:else if explore.layout === 'table'}
		<FitItem id="results-columns" steps="icon:1">
			<ColumnsMenu
				columns={telling(hitCols.offered, hits)}
				shown={hitCols.shownKeys}
				ontoggle={(key) => hitCols.toggle(key)}
			>
				<label class="text-muted-foreground flex cursor-pointer items-center gap-1.5 select-none">
					<Switch
						bind:checked={() => hitCols.wrap, (wrap) => hitCols.wrapText(wrap)}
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
			phrases={ds.findsPhrases}
		/>
		<HelpPopover
			{examples}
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
		from={{
			dataset: ds.id,
			...from,
			mediaKind: ds.mediaKind,
		}}
		origin={explore.mapSelection ? explore.mapSelection.of : browseRows ? 'rows' : 'search'}
		empty={nothingListed(ds)}
		busy={selectionBusy}
	/>
{/snippet}

<!-- What the panel shows could not be read: said with the way to read it again, unless the request itself was refused. -->
{#snippet failed(what: string, error: unknown)}
	{#if isVersionGone(error)}
		<VersionGoneNote />
	{:else}
		<div class="flex flex-col items-center gap-2 px-6 py-8 text-center text-sm">
			<p class="text-destructive max-w-full break-words" role="alert">
				{what}: {failureText(error)}
			</p>
			{#if !refusesRequest(statusOf(error) ?? 0)}
				<Button variant="secondary" size="sm" onclick={() => void explore.refresh()}
					>Try again</Button
				>
			{/if}
		</div>
	{/if}
{/snippet}

<!-- A container: the controls fit the PANEL's width, which the dock changes independently of the
     window's (CSS container queries, `@lg` and up). -->
<PanelFrame
	{fit}
	name="Results"
	scopeLabel={searchable ? 'Search' : 'Scope'}
	scopeRow={searchable}
	{scope}
	filters={filterable ? filters : undefined}
	{modes}
	{more}
	footer={footerFields}
	{controls}
	{action}
>
	<div class="@container h-full min-h-0">
		{#if dials.refusedFile}
			<p class="text-destructive px-3 py-1.5 text-xs" role="alert">{dials.refusedFile}</p>
		{/if}
		{#if explore.error && hits.length > 0}
			<p class="text-destructive px-3 py-1.5 text-xs" role="alert">
				{explore.error}
			</p>
		{/if}
		{#if browsingDocuments}
			{#if documents?.error && !documents.current}
				{@render failed('The documents could not be read', documents.error)}
			{:else if !documents?.current}
				<ListSkeleton
					layout={explore.layout}
					perRow={gridCols}
					pictures={ds.hasPreview}
					label="Reading the documents…"
				/>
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
				<table class={TABLE} aria-label="Documents">
					<thead>
						<tr>
							{#each docCols.shown as c (c.key)}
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
							<tr
								class={rowLook(activeDocId === id)}
								onclick={(e) => {
									if (isPlainClick(e)) openDocument(doc);
								}}
							>
								{#each docCols.shown as c (c.key)}
									{#if c.key === 'thumbnail'}
										<td class={[CELL, 'w-px']}>
											<RowPreview
												row={doc}
												class="bg-muted h-8 w-12 max-w-none rounded-xs object-cover object-top"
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
										aria-label={`Open ${itemTitle(ds, doc)}`}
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
						{@const length = ds.duration(doc)}
						{@const facts = ds.facts(doc, length !== null)}
						{@const isOpen = activeDocId === ds.docId(doc)}
						<li>
							<button
								type="button"
								onclick={() => openDocument(doc)}
								aria-pressed={isOpen}
								class={[
									'hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-3 px-3 py-2 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 focus-visible:ring-inset',
									isOpen && 'bg-secondary shadow-[inset_2px_0_0_0_var(--primary)]',
								]}
							>
								{#if ds.hasPreview}
									<RowPreview
										row={doc}
										class="bg-muted h-12 w-[72px] shrink-0 rounded-sm object-cover object-top"
									/>
								{/if}
								<span class="flex min-w-0 flex-1 flex-col gap-1">
									<span class="truncate text-sm">{itemTitle(ds, doc)}</span>
									<Facts {facts} span={length === null ? null : fmtTime(length)} />
								</span>
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		{:else if browseRows && browseRows.error && !browseRows.current}
			{@render failed('The rows could not be read', browseRows.error)}
		{:else if browseRows && !browseRows.current}
			<ListSkeleton
				layout={explore.layout}
				perRow={gridCols}
				pictures={ds.hasPreview}
				label="Reading the rows…"
			/>
		{:else if browseRows && hits.length === 0 && explore.filters.length === 0}
			<p class="text-muted-foreground px-6 py-8 text-center text-sm">
				This dataset has no rows to browse.
			</p>
		{:else if explore.loadingHits}
			<ListSkeleton
				layout={explore.layout}
				perRow={gridCols}
				pictures={ds.hasPreview}
				label={explore.mapSelection ? 'Reading the selection…' : 'Searching…'}
			/>
		{:else if explore.error && hits.length === 0}
			{@render failed('Search failed', explore.failure)}
		{:else if hits.length === 0}
			<Empty.Root size="sm" class="h-full">
				<Empty.Header>
					<Empty.Media variant="icon"><SearchX /></Empty.Media>
					<Empty.Title>{nothing.title}</Empty.Title>
					{#if nothing.next}<Empty.Description>{nothing.next}</Empty.Description>{/if}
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
				columns={hitCols}
				{table}
				query={explore.spec.q}
				onselect={(hit) => open(hit)}
			/>
		{:else}
			<HitList {hits} query={explore.spec.q} {active} onselect={(hit) => open(hit)} />
		{/if}
	</div>
</PanelFrame>
