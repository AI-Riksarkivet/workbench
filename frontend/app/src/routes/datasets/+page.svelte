<script lang="ts">
	/**
	 * The datasets the deployment's sources show the reader, as a gallery: each dataset a card with its cover, or a line
	 * of a list, under the source that holds it, found by a search, a kind or a source, which the address holds.
	 *
	 * A lakehouse lists them on the reader's own read, so a dataset it does not let them read is not here; any other
	 * source lists what its catalog holds. The list opens no dataset, so it answers in the time the sources take to name
	 * them: a dataset the reader has not opened yet comes with only its tables' names, and its card reads the rest at the
	 * list's own door (`datasetSummary`), which answers why a dataset cannot be opened rather than failing, so the list
	 * makes no request that fails for it. The viewer answers by a deadline with the sources that answered, so a slow or
	 * failing source says so on its own shelf, with a way to read the list again, and never hides the others.
	 */
	import { who } from '#lib/shell/who.svelte.ts';
	import { onMount, tick, untrack } from 'svelte';
	import { page } from '$app/state';
	import { afterNavigate, goto, replaceState } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { CircleAlert, LayoutGrid, Lock, Rows3, SearchX } from '@lucide/svelte';
	import { Alert, AlertDescription, AlertTitle } from '@ui-kit/core/alert';
	import { Button } from '@ui-kit/core/button';
	import { cardVariants } from '@ui-kit/core/card';
	import * as Empty from '@ui-kit/core/empty';
	import { SearchInput } from '@ui-kit/core/search-input';
	import { Select } from '@ui-kit/core/select';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import * as ToggleGroup from '@ui-kit/core/toggle-group';
	import {
		datasetSummary,
		fetchDatasets,
		type DatasetSummary,
		type SourceListing,
	} from '#lib/api/datasets.api.ts';
	import { listProjects } from '#lib/api/projects.api.ts';
	import { datasetParts, datasetName, toldApart } from '#lib/dataset-label.ts';
	import { failureText, isPassing } from '#lib/failure.ts';
	import DatasetCard from '#lib/gallery/DatasetCard.svelte';
	import {
		EVERYTHING,
		KIND_NAMES,
		kindCounts,
		KINDS,
		readGalleryQuery,
		shelves,
		writeGalleryQuery,
		type GalleryQuery,
		type Kind,
		type Sort,
	} from '#lib/gallery/gallery.ts';
	import { titleOf } from '#lib/nav.ts';
	import { linkWith, projectOf } from '#lib/project.ts';

	let { data } = $props();

	const project = $derived(projectOf(page.url));
	// The project rides every link (`?project=`).
	const projectQuery = $derived(project === null ? '' : `?${new URLSearchParams({ project })}`);
	/** A dataset's page, by its route id, with the reader's project kept (`?project=`). */
	const pageOf = (id: string): string =>
		`${resolve('/datasets/[id]', { id: encodeURIComponent(id) })}${projectQuery}`;

	const datasets = $derived(fetchDatasets());
	// The projects the reader can see, across their organisations: the one chosen is what a send from this
	// dataset's search or atlas goes into, and what every link keeps (`?project=`).
	const projectReads = $derived((who.me?.orgs ?? []).map((o) => listProjects({ tenant: o.org })));
	const projects = $derived(
		projectReads.flatMap((read) =>
			read.current?.ok
				? read.current.data.projects.map((p) => ({ value: p.project_id, label: p.title || p.slug }))
				: [],
		),
	);
	const projectOptions = $derived([
		{ value: '', label: 'No project' },
		...projects,
		...(project !== null && !projects.some((p) => p.value === project)
			? [{ value: project, label: `${project} (none you belong to)`, disabled: true }]
			: []),
	]);

	const sources = $derived(datasets.current?.sources ?? []);
	const listed = $derived(sources.flatMap((s) => s.datasets));

	// A dataset as its card shows it, its facts or why it cannot be opened: the list's, or read at the list's door when
	// the list holds neither.
	const reads = $derived(
		new Map(
			listed
				.filter((d) => d.facts === null && d.unopenable === null)
				.map((d) => [d.id, datasetSummary(d.id)]),
		),
	);
	const byId = $derived(new Map(listed.map((d) => [d.id, d])));
	const factsOf = (id: string) => byId.get(id)?.facts ?? reads.get(id)?.current?.facts ?? null;
	const unopenableOf = (id: string): string | null =>
		byId.get(id)?.unopenable ?? reads.get(id)?.current?.unopenable ?? null;
	/** A read that was not answered, which is the viewer's word on nothing: said as it is, with the way to ask again. */
	function unreadOf(id: string) {
		const read = reads.get(id);
		if (!read?.error || read.current) return null;
		return {
			why: failureText(read.error),
			passing: isPassing(read.error),
			asking: read.loading,
			again: () => read.refresh().catch(() => {}),
		};
	}
	const unread = $derived(listed.filter((d) => unreadOf(d.id) !== null));
	const readAgain = (): void => {
		for (const { id } of unread) void unreadOf(id)?.again();
	};

	// WHAT IS ASKED is the address's (`?q=`, `kind=`, `source=`, `sort=`), so a link, a reload and Back show the same
	// shelves; it is written in place as it changes, so a word typed is no step of the history.
	let query = $state.raw<GalleryQuery>(untrack(() => readGalleryQuery(page.url.searchParams)));
	afterNavigate(() => {
		query = readGalleryQuery(page.url.searchParams);
	});
	function ask(change: Partial<GalleryQuery>): void {
		query = { ...query, ...change };
		const address = writeGalleryQuery(query, new URLSearchParams(location.search));
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the same path, its query changed
		replaceState(address.size > 0 ? `?${address}` : location.pathname, page.state);
	}

	const shelved = $derived(shelves(sources, factsOf, query));
	/** The tables that publishes wrote, of every source: a shelf of their own, after the datasets they label. */
	const isLabels = (id: string): boolean => factsOf(id)?.published_labels ?? false;
	const published = $derived(
		shelved.flatMap(({ datasets: held }) => held.filter((d) => isLabels(d.id))),
	);
	const shown = $derived(
		shelved
			.map((shelf) => ({ ...shelf, datasets: shelf.datasets.filter((d) => !isLabels(d.id)) }))
			.filter((shelf) => shelf.datasets.length > 0 || !narrowed),
	);
	/** What tells apart those of one name, over the whole page: two sources may hold one each. */
	const apart = $derived(toldApart(listed.map(({ id }) => ({ id, name: datasetName(id) }))));
	const counts = $derived(kindCounts(sources, factsOf));
	const kinds = $derived(KINDS.filter((k) => (counts[k] ?? 0) > 0 || query.kind === k));
	const narrowed = $derived(query.q.trim() !== '' || query.kind !== null || query.source !== null);
	const found = $derived(shelved.reduce((n, s) => n + s.datasets.length, 0));

	/** GALLERY or LIST, a per-browser preference: covers to recognise a dataset by, lines to run down many. */
	const VIEW_KEY = 'workbench-datasets-view';
	let view = $state<'gallery' | 'list'>('gallery');
	onMount(() => {
		try {
			if (localStorage.getItem(VIEW_KEY) === 'list') view = 'list';
		} catch {
			// A browser refusing storage keeps the gallery.
		}
	});
	function setView(next: string): void {
		view = next === 'list' ? 'list' : 'gallery';
		try {
			localStorage.setItem(VIEW_KEY, view);
		} catch {
			// Not kept; the view still changes.
		}
	}

	const SOURCE_KINDS = {
		sjobod: 'Lakehouse',
		namespace: 'Lance namespace',
		tables: 'Lance tables',
	} as const;

	const empty = $derived(
		sources.every(
			(s) => s.datasets.length === 0 && s.unlisted.length === 0 && s.unanswered === null,
		),
	);

	/** Why a source is not shown in full: it did not answer by the list's deadline, or its root (`<source>~`, which names
	 *  the whole source) could not be listed at all. */
	const cutOf = (source: SourceListing): string | null =>
		source.unanswered ?? source.unlisted.find((u) => u.id === `${source.name}~`)?.reason ?? null;
	const cut = $derived(sources.filter((s) => cutOf(s) !== null));

	/** What of a source could not be listed, but for its root when the shelf already says why. */
	const notListedOf = (source: SourceListing): SourceListing['unlisted'] =>
		source.unlisted.filter((item) => source.unanswered !== null || item.id !== `${source.name}~`);
	const namespaceOf = (id: string): string => datasetParts(id).namespace ?? 'the root';

	let heading: HTMLHeadingElement | undefined = $state();

	/** Read the list again, once at a time. A read that fails keeps the list it had and says why; one that leaves no
	 *  source out removes the button pressed, and the focus goes to the page's heading. */
	async function tryAgain(): Promise<void> {
		if (datasets.loading) return;
		await datasets.refresh().catch(() => {});
		await tick();
		const lost = document.activeElement === null || document.activeElement === document.body;
		if (cut.length === 0 && lost) heading?.focus();
	}

	function chooseProject(value: string): void {
		// One history entry per change, so Back is the project as it was.
		const address = writeGalleryQuery(query, new URLSearchParams());
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- `linkWith` resolves the path through `$app/paths`
		void goto(linkWith(value === '' ? null : value)(`/datasets?${address}`), { reset: false });
	}
</script>

<svelte:head><title>{titleOf('Datasets')}</title></svelte:head>

{#snippet waiting(cards: number)}
	<ul
		class={view === 'gallery'
			? 'grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-4'
			: cardVariants({ class: 'divide-border flex flex-col divide-y overflow-hidden' })}
		aria-hidden="true"
	>
		{#each { length: cards }, i (i)}
			{#if view === 'gallery'}
				<li class={cardVariants({ class: 'flex flex-col overflow-hidden' })}>
					<Skeleton class="h-36 rounded-none" />
					<div class="flex flex-col gap-2 p-3">
						<Skeleton class="h-4 w-1/2" />
						<Skeleton class="h-3 w-3/4" />
						<Skeleton class="mt-1 h-3 w-1/3" />
					</div>
				</li>
			{:else}
				<li class="flex h-11 items-center gap-4 px-3">
					<Skeleton class="size-4" />
					<Skeleton class="h-3 w-1/5" />
					<Skeleton class="h-3 w-1/4" />
				</li>
			{/if}
		{/each}
	</ul>
{/snippet}

{#snippet cards(held: readonly DatasetSummary[], label: string)}
	<ul
		class={view === 'gallery'
			? 'grid grid-cols-[repeat(auto-fill,minmax(17rem,1fr))] gap-4'
			: cardVariants({
					class: 'divide-border flex flex-col divide-y overflow-hidden',
				})}
		aria-label={label}
	>
		{#each held as dataset (dataset.id)}
			<DatasetCard
				{dataset}
				{view}
				href={pageOf(dataset.id)}
				apart={apart.get(dataset.id)}
				facts={factsOf(dataset.id)}
				unopenable={unopenableOf(dataset.id)}
				unread={unreadOf(dataset.id)}
			/>
		{/each}
	</ul>
{/snippet}

<div class="relative flex w-full min-w-0 flex-1 flex-col overflow-y-auto">
	<div class="mx-auto flex w-full max-w-[100rem] flex-col gap-6 px-6 py-5">
		<header class="flex items-center gap-3">
			<h1 class="text-xl outline-none" tabindex="-1" bind:this={heading}>Datasets</h1>
			{#if datasets.current}
				<p class="text-muted-foreground text-sm" role="status" data-testid="datasets-count">
					{narrowed ? `${found} of ${listed.length}` : listed.length}
					<span class="sr-only">{listed.length === 1 ? 'dataset' : 'datasets'}</span>
				</p>
				{#if cut.length > 0}
					<!-- A source that did not answer may stand below what the window shows: said up here too, with the way to it. -->
					<Button
						variant="ghost"
						size="sm"
						onclick={() =>
							document
								.getElementById(`source-${cut[0]?.name}`)
								?.scrollIntoView({ block: 'center' })}
					>
						<CircleAlert class="text-warning size-3.5" />
						{cut.length === 1 ? 'One source' : `${cut.length} sources`} not shown in full
					</Button>
				{/if}
			{/if}
			<div
				class="ml-auto flex items-center gap-2 text-sm"
				title="The project what you send from a dataset goes into"
			>
				<span class="text-muted-foreground" aria-hidden="true">Project</span>
				<Select
					value={project ?? ''}
					ariaLabel="Project"
					options={projectOptions}
					onValueChange={chooseProject}
				/>
			</div>
		</header>

		{#if !datasets.current && datasets.error}
			<Alert variant="destructive" live="assertive">
				<CircleAlert aria-hidden="true" />
				<AlertTitle>The datasets could not be read</AlertTitle>
				<AlertDescription>
					<p>{failureText(datasets.error)}</p>
					<Button
						variant="secondary"
						size="sm"
						class="mt-2"
						onclick={() => void datasets.refresh().catch(() => {})}>Try again</Button
					>
				</AlertDescription>
			</Alert>
		{:else if !datasets.current}
			<p class="sr-only" role="status">Reading the datasets…</p>
			<div class="flex gap-2"><Skeleton class="h-8 w-64" /><Skeleton class="h-8 w-80" /></div>
			<Skeleton class="h-5 w-48" />
			{@render waiting(8)}
		{:else if empty}
			<Empty.Root variant="card">
				<Empty.Header>
					<Empty.Media variant="icon"><Lock /></Empty.Media>
					<Empty.Title>No source shows you a dataset</Empty.Title>
					<Empty.Description
						>A lakehouse lists a dataset once it grants you a read on it.</Empty.Description
					>
				</Empty.Header>
			</Empty.Root>
		{:else}
			<!-- Stays in reach over a long gallery. -->
			<div
				class="bg-background sticky top-0 z-10 -my-2 flex flex-wrap items-center gap-2 py-2"
				role="search"
				aria-label="Find a dataset"
			>
				<SearchInput
					label="Search the datasets"
					class="max-w-72 min-w-52 flex-1"
					value={query.q}
					onValueChange={(q) => ask({ q })}
				/>
				{#if kinds.length > 1 || (kinds.length > 0 && unread.length > 0)}
					<ToggleGroup.Root
						label="Kind"
						value={query.kind ?? 'all'}
						onValueChange={(kind) => ask({ kind: kind === 'all' ? null : (kind as Kind) })}
					>
						<ToggleGroup.Item value="all">All</ToggleGroup.Item>
						{#each kinds as kind (kind)}
							<ToggleGroup.Item value={kind}
								>{KIND_NAMES[kind]}
								<span class="text-muted-foreground text-xs tabular-nums max-[1400px]:hidden"
									>{counts[kind] ?? 0}</span
								></ToggleGroup.Item
							>
						{/each}
					</ToggleGroup.Root>
				{/if}
				{#if unread.length > 0}
					<!-- What the kinds beside it leave out: nobody knows yet what these are. -->
					<Button variant="ghost" size="sm" title="Read them again" onclick={readAgain}
						>{unread.length} not read yet</Button
					>
				{/if}
				{#if sources.length > 1}
					<Select
						value={query.source ?? ''}
						ariaLabel="Source"
						onValueChange={(source) => ask({ source: source || null })}
						options={[
							{ value: '', label: 'Every source' },
							...sources.map((s) => ({ value: s.name, label: s.title || s.name })),
						]}
					/>
				{/if}
				<div class="ml-auto flex items-center gap-2">
					<Select
						value={query.sort}
						ariaLabel="Order"
						onValueChange={(sort) => ask({ sort: sort as Sort })}
						options={[
							{ value: 'name', label: 'By name' },
							{ value: 'rows', label: 'Most rows' },
						]}
					/>
					<ToggleGroup.Root label="Show as" value={view} onValueChange={setView}>
						<ToggleGroup.Item value="gallery" aria-label="Gallery" title="Gallery"
							><LayoutGrid /></ToggleGroup.Item
						>
						<ToggleGroup.Item value="list" aria-label="List" title="List"
							><Rows3 /></ToggleGroup.Item
						>
					</ToggleGroup.Root>
				</div>
			</div>

			{#if datasets.error}
				<Alert variant="warning" live="assertive" size="sm">
					<CircleAlert aria-hidden="true" />
					<AlertDescription
						>The list could not be read again just now ({failureText(
							datasets.error,
						)}): it shows what
						it last read.</AlertDescription
					>
				</Alert>
			{/if}

			{#each shown as { source, datasets: held } (source.name)}
				{@const why = cutOf(source)}
				<section class="flex flex-col gap-3" aria-labelledby="source-{source.name}">
					<header class="flex items-baseline gap-2.5">
						<h2 id="source-{source.name}" class="text-base">{source.title || source.name}</h2>
						<p class="text-muted-foreground flex items-baseline gap-2.5 text-xs">
							<span>{SOURCE_KINDS[source.kind]}</span>
							{#if source.kind !== 'sjobod'}
								<span class="inline-flex items-center gap-1"
									><Lock class="size-3 self-center" aria-hidden="true" />read-only</span
								>
							{/if}
							{#if source.datasets.length > 0}
								<span class="tabular-nums">{held.length}</span>
							{/if}
						</p>
					</header>
					{#if why !== null}
						<Alert variant="warning" size="sm" data-testid="source-cut">
							<CircleAlert aria-hidden="true" />
							<AlertDescription class="flex items-center justify-between gap-3">
								{#if datasets.loading}
									<span>Reading the list again…</span>
								{:else}
									<span
										>{source.datasets.length > 0
											? 'Shown only as far as it answered'
											: 'Not shown'}: {why}</span
									>
								{/if}
								<Button
									variant="secondary"
									size="xs"
									aria-disabled={datasets.loading}
									onclick={() => void tryAgain()}>Try again</Button
								>
							</AlertDescription>
						</Alert>
					{/if}
					{#if held.length > 0}
						{@render cards(held, `Datasets in ${source.title || source.name}`)}
					{:else if why === null && source.unlisted.length === 0}
						<p class="text-muted-foreground text-sm">This source shows you no dataset.</p>
					{/if}
					{#if notListedOf(source).length > 0 && !narrowed}
						<ul class="text-muted-foreground flex flex-col gap-0.5 text-xs" aria-label="Not listed">
							{#each notListedOf(source) as item (item.id)}
								<li>
									<span class="font-mono break-all">{namespaceOf(item.id)}</span> could not be read: {item.reason}
								</li>
							{/each}
						</ul>
					{/if}
					{#if source.truncated}
						<p class="text-muted-foreground text-xs">
							This source holds more namespaces than one listing walks; not every dataset is shown.
						</p>
					{/if}
				</section>
			{/each}

			{#if published.length > 0}
				<section class="flex flex-col gap-3" aria-labelledby="published-labels">
					<header class="flex items-baseline gap-2.5">
						<h2 id="published-labels" class="text-base">Published labels</h2>
						<p class="text-muted-foreground flex items-baseline gap-2.5 text-xs">
							<span>What projects have written out. Open a dataset to see them on its items.</span>
							<span class="tabular-nums">{published.length}</span>
						</p>
					</header>
					{@render cards(published, 'Published labels')}
				</section>
			{:else if shown.length === 0}
				<Empty.Root variant="card">
					<Empty.Header>
						<Empty.Media variant="icon"><SearchX /></Empty.Media>
						<Empty.Title>No dataset matches</Empty.Title>
						<Empty.Description
							>Nothing among the {listed.length} here is called that or is of that kind.</Empty.Description
						>
					</Empty.Header>
					<Empty.Content
						><Button
							size="sm"
							variant="secondary"
							onclick={() => ask({ ...EVERYTHING, sort: query.sort })}>Show every dataset</Button
						></Empty.Content
					>
				</Empty.Root>
			{/if}
		{/if}
	</div>
</div>
