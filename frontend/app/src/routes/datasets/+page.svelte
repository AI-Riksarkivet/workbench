<script lang="ts">
	/**
	 * The datasets the deployment's sources show the reader, grouped by source, each a link to its page.
	 * A lakehouse lists them on the reader's own read, so a dataset it does not let them read is not here;
	 * any other source lists what its catalog holds. A dataset that carries a workbench descriptor is a
	 * media dataset; one that carries none is a plain table, shown from its schema. What could not be
	 * listed or opened is listed too, with the reason. The list opens no dataset, so it answers in the
	 * time the sources take to name them: a dataset the reader has not opened yet comes with only its
	 * tables' names, and its card reads the rest at the list's own door (`datasetSummary`), which answers
	 * why a dataset cannot be opened rather than failing, so the list makes no request that fails for it.
	 * The viewer answers by a deadline with the sources that answered, so a slow or failing source is named
	 * above the list with why, beside a way to read the list again, and never hides the others.
	 */
	import { tick } from 'svelte';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { Button } from '@ui-kit/core/button';
	import {
		datasetSummary,
		fetchDatasets,
		type DatasetSummary,
		type SourceListing,
	} from '#lib/api/datasets.api.ts';
	import { listProjects } from '#lib/api/projects.api.ts';
	import { linkWith, projectOf } from '#lib/project.ts';
	import { titleOf } from '#lib/nav.ts';
	import { datasetParts } from '#lib/dataset-label.ts';

	let { data } = $props();

	const project = $derived(projectOf(page.url));
	/** A dataset's page, by its route id, with the reader's project kept (`?project=`). */
	const pageOf = (id: string): string =>
		`${resolve('/datasets/[id]', { id: encodeURIComponent(id) })}${projectQuery}`;

	// The project rides every link (`?project=`).
	const projectQuery = $derived(project === null ? '' : `?${new URLSearchParams({ project })}`);
	const datasets = $derived(fetchDatasets());
	// The projects the reader can see, across their organisations: the one chosen is what a send from this
	// dataset's search or atlas goes into, and what every link keeps (`?project=`).
	const projectReads = $derived((data.me?.orgs ?? []).map((o) => listProjects({ tenant: o.org })));
	const projects = $derived(
		projectReads.flatMap((read) =>
			read.current?.ok
				? read.current.data.projects.map((p) => ({ id: p.project_id, name: p.title || p.slug }))
				: [],
		),
	);

	const rows = (tables: Record<string, { row_count: number }>): number =>
		Object.values(tables).reduce((sum, t) => sum + t.row_count, 0);

	const counted = (n: number, noun: string): string =>
		`${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;

	/** A dataset's name within its source: its namespace, or, at the source's root, its tables. */
	const nameOf = (id: string, tables: string[] = []): string =>
		datasetParts(id).namespace ?? ([...tables].sort().join(', ') || 'the root');

	/** A dataset as its card shows it, its facts or why it cannot be opened: the list's, or read at the
	 *  list's door when the list holds neither. */
	const summaryOf = (dataset: DatasetSummary) =>
		dataset.facts === null && dataset.unopenable === null
			? datasetSummary(dataset.id)
			: { current: { facts: dataset.facts, unopenable: dataset.unopenable }, error: undefined };

	/** A capability the descriptor declares, as its chip names it: sentence case, like the source-kind chip beside it. */
	const capabilityName = (capability: string): string => {
		const words = capability.replaceAll('_', ' ');
		return words.charAt(0).toUpperCase() + words.slice(1);
	};

	const KIND_NAMES = {
		rask: 'Lakehouse',
		namespace: 'Lance namespace',
		tables: 'Lance tables',
	} as const;

	const sources = $derived(datasets.current?.sources ?? []);
	const empty = $derived(
		sources.every(
			(s) => s.datasets.length === 0 && s.unlisted.length === 0 && s.unanswered === null,
		),
	);

	/** The id of a source's root (`<source>~`), which names the whole source when its listing fails. */
	const rootOf = (name: string): string => `${name}~`;

	/** The sources not shown in full, each with why: it did not answer by the list's deadline, or its root
	 *  could not be listed at all. The notice names them, and each one's own section says it once. */
	const leftOut = $derived(
		sources.flatMap((s) => {
			const root = s.unlisted.find((u) => u.id === rootOf(s.name));
			const reason = s.unanswered ?? root?.reason ?? null;
			return reason === null
				? []
				: [
						{
							name: s.name,
							title: s.title || s.name,
							partly: s.datasets.length > 0,
							reason,
							rootReported: s.unanswered === null && root !== undefined,
						},
					];
		}),
	);
	const leftOutByName = $derived(new Map(leftOut.map((s) => [s.name, s])));

	/** What of a source could not be listed, but for its root when the notice already says why. */
	const notListedOf = (source: SourceListing): SourceListing['unlisted'] =>
		source.unlisted.filter(
			(item) => !(leftOutByName.get(source.name)?.rootReported && item.id === rootOf(source.name)),
		);

	let heading: HTMLHeadingElement | undefined = $state();

	/** Read the list again, once at a time. A read that fails keeps the list it had and says why in the
	 *  notice (`datasets.error`); one that names no source left out removes the notice, and the focus, when
	 *  it went with it, goes to the page's heading. */
	async function tryAgain(): Promise<void> {
		if (datasets.loading) return;
		await datasets.refresh().catch(() => {});
		await tick();
		const lost = document.activeElement === null || document.activeElement === document.body;
		if (leftOut.length === 0 && lost) heading?.focus();
	}

	function chooseProject(event: Event): void {
		const value = (event.currentTarget as HTMLSelectElement).value;
		// One history entry per change, so Back is the project as it was.
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- `linkWith` resolves the path through `$app/paths`
		void goto(linkWith(value === '' ? null : value)('/datasets'), { reset: false });
	}

	const message = (err: unknown): string =>
		typeof err === 'object' && err !== null && 'body' in err
			? String((err as { body: { message?: unknown } }).body.message)
			: String(err);
</script>

<svelte:head><title>{titleOf('Datasets')}</title></svelte:head>

<div class="mx-auto flex w-full max-w-5xl flex-col gap-4 overflow-y-auto p-4 sm:p-6">
	<header class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<h1 class="text-2xl font-semibold outline-none" tabindex="-1" bind:this={heading}>
				Datasets
			</h1>
			<p class="text-muted-foreground text-sm">What the deployment's sources let you read.</p>
		</div>
		<label class="flex items-center gap-2 text-sm">
			<span class="text-muted-foreground">Project</span>
			<select
				class="border-input bg-background focus-visible:ring-ring/50 h-8 rounded-lg border px-2 text-sm outline-none focus-visible:ring-3"
				value={project ?? ''}
				onchange={chooseProject}
			>
				<option value="">No project</option>
				{#each projects as p (p.id)}
					<option value={p.id}>{p.name}</option>
				{/each}
				{#if project !== null && !projects.some((p) => p.id === project)}
					<option value={project} disabled>{project} (none you belong to)</option>
				{/if}
			</select>
		</label>
	</header>

	{#if datasets.error && !datasets.current}
		<div class="flex flex-wrap items-center gap-3">
			<p class="text-destructive text-sm" role="alert">
				The datasets could not be read: {message(datasets.error)}
			</p>
			<Button variant="outline" size="sm" onclick={() => void datasets.refresh()}>Try again</Button>
		</div>
	{:else if !datasets.current}
		<p class="text-muted-foreground text-sm" role="status">Reading the datasets…</p>
	{:else if empty}
		<div class="text-muted-foreground flex flex-col gap-1 text-sm">
			<p>No source shows you a dataset.</p>
			<p>A lakehouse lists a dataset once it grants you a read on it.</p>
		</div>
	{:else}
		{#if leftOut.length > 0}
			<div
				role="status"
				aria-label="Sources not shown in full"
				class="flex flex-wrap items-start justify-between gap-3 rounded-xl border p-3 text-sm"
			>
				{#if datasets.loading}
					<p>Reading the list again…</p>
				{:else}
					{#if datasets.error}
						<p role="alert">
							The list could not be read again just now ({message(datasets.error)}): it shows what
							it last read.
						</p>
					{/if}
					<ul class="flex flex-col gap-0.5">
						{#each leftOut as source (source.name)}
							<li>
								<span class="font-medium">{source.title}</span>
								{source.partly ? 'is shown only as far as it answered' : 'is not shown'}: {source.reason}
							</li>
						{/each}
					</ul>
				{/if}
				<Button
					variant="outline"
					size="sm"
					aria-disabled={datasets.loading}
					onclick={() => void tryAgain()}>Try again</Button
				>
			</div>
		{/if}
		{#each sources as source (source.name)}
			<section class="flex flex-col gap-2" aria-labelledby="source-{source.name}">
				<header class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
					<h2 id="source-{source.name}" class="text-base font-semibold">
						{source.title || source.name}
					</h2>
					<span class="text-muted-foreground font-mono text-xs">{source.name}</span>
					<span class="bg-muted rounded px-1.5 py-0.5 text-xs">{KIND_NAMES[source.kind]}</span>
					{#if source.kind !== 'rask'}
						<span class="text-muted-foreground text-xs">read-only</span>
					{/if}
				</header>
				{#if source.datasets.length > 0}
					<ul
						class="grid gap-3 sm:grid-cols-2"
						aria-label="Datasets in {source.title || source.name}"
					>
						{#each source.datasets as dataset (dataset.id)}
							{@const read = summaryOf(dataset)}
							{@const facts = read.current?.facts}
							{@const unopenable = read.current?.unopenable}
							<li>
								<!-- The route id resolved by `pageOf`, with the reader's ?project= after it, which the rule cannot see. -->
								<!-- eslint-disable svelte/no-navigation-without-resolve -->
								<!-- A dataset known not to open is not preloaded on hover: its page's read is refused, and
								     only following the link asks it. -->
								<a
									href={pageOf(dataset.id)}
									data-sveltekit-preload-data={unopenable ? 'off' : undefined}
									class="hover:bg-accent focus-visible:ring-ring/50 flex h-full flex-col gap-1 rounded-xl border p-4 outline-none focus-visible:ring-3"
								>
									<span class="flex items-start justify-between gap-2">
										<span class="font-mono text-sm font-medium break-all"
											>{nameOf(dataset.id, dataset.tables)}</span
										>
										{#if facts}
											<span
												class={[
													'shrink-0 rounded px-1.5 py-0.5 text-xs',
													facts.stamped
														? 'bg-primary/10 text-primary'
														: 'bg-muted text-muted-foreground',
												]}>{facts.stamped ? 'Media' : 'Table'}</span
											>
										{/if}
									</span>
									{#if facts}
										<span class="text-muted-foreground text-xs">
											{counted(Object.keys(facts.tables).length, 'table')} · {counted(
												rows(facts.tables),
												'row',
											)}
										</span>
										{#if facts.capabilities.length > 0}
											<span class="flex flex-wrap gap-1">
												{#each facts.capabilities as capability (capability)}
													<span class="bg-muted rounded px-1.5 py-0.5 text-xs"
														>{capabilityName(capability)}</span
													>
												{/each}
											</span>
										{/if}
										{#if facts.problem}
											<span class="text-muted-foreground text-xs"
												>Shown as a table: {facts.problem}</span
											>
										{/if}
										{#each Object.entries(facts.unreadable) as [table, reason] (table)}
											<span class="text-muted-foreground text-xs"
												><span class="font-mono">{table}</span> could not be opened: {reason}</span
											>
										{/each}
									{:else if unopenable}
										<span class="text-muted-foreground text-xs"
											>{counted(dataset.tables.length, 'table')} · could not be opened: {unopenable}</span
										>
									{:else if read.error}
										<span class="text-muted-foreground text-xs"
											>{counted(dataset.tables.length, 'table')} · could not be opened: {message(
												read.error,
											)}</span
										>
									{:else}
										<span class="text-muted-foreground text-xs" role="status"
											>{counted(dataset.tables.length, 'table')} · reading…</span
										>
									{/if}
								</a>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							</li>
						{/each}
					</ul>
				{:else if !leftOutByName.has(source.name) && source.unlisted.length === 0}
					<p class="text-muted-foreground text-sm">This source shows you no dataset.</p>
				{/if}
				{#if leftOutByName.get(source.name)}
					{@const left = leftOutByName.get(source.name)}
					<p class="text-muted-foreground text-sm">
						{left?.partly ? 'Shown only as far as it answered' : 'Not shown'}: {left?.reason}
					</p>
				{/if}
				{#if notListedOf(source).length > 0}
					<ul class="text-muted-foreground flex flex-col gap-0.5 text-xs" aria-label="Not listed">
						{#each notListedOf(source) as item (item.id)}
							<li>
								<span class="font-mono break-all">{nameOf(item.id)}</span> could not be read: {item.reason}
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
	{/if}
</div>
