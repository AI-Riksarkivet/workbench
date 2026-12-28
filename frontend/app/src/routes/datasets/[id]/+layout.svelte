<script lang="ts">
	/**
	 * One dataset: its dock (`/datasets/[id]`, named by the dataset's id), whose panels are every view of the
	 * dataset (`#lib/dock`). What the layout adds is the dataset's failure states: a viewer that did not
	 * answer, told apart from a dataset the reader cannot see; the one place a dataset is opened for the explorer
	 * and the plain table, `DatasetScope`, around the page it renders, so only a load's result that is shown opens one;
	 * and what the status bar says of the dataset (`DatasetStatus`), whose Refresh reads it again at newer versions.
	 */
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { afterNavigate, beforeNavigate, invalidateAll } from '$app/navigation';
	import { Button } from '@ui-kit/core/button';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import { AS_OF, openAsOf } from '#lib/dock/as-of.ts';
	import DatasetScope from '#lib/dock/DatasetScope.svelte';
	import DatasetStatus from '#lib/dock/DatasetStatus.svelte';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';
	import { datasetFacts, factsAsOf, refreshFactsAtLatest } from '#lib/api/datasets.api.ts';
	import { datasetName } from '#lib/dataset-label.ts';
	import { nameCrumb } from '#lib/shell/crumb-names.svelte.ts';
	import { reading as versionsRead, readingOf, versionsOf } from '#lib/api/reading.ts';
	import { versionGone } from '#lib/api/version-gone.svelte.ts';
	import { datasetView } from '#lib/api/explore.api.ts';
	import { projectOf } from '#lib/project.ts';

	let { data, children } = $props();
	const id = $derived(data.id);
	const name = $derived(datasetName(id));
	// The breadcrumb names the dataset as the sidebar and the list do, its id the tooltip.
	$effect(() => nameCrumb(page.url.pathname, { label: name, title: id }));
	const project = $derived(projectOf(page.url));
	const isPlain = $derived(data.facts !== null && !data.facts.stamped);
	/** What the dataset is described as, by content: a description saved again changes what feeds each panel (its atlas,
	 *  graph, tree, frames and pictures, a row's key), so its dock is mounted afresh as a plain table described is. The
	 *  same description read again (another `?table=`, a refresh) is the same dock. */
	const described = $derived(
		data.view === null ? '' : JSON.stringify(data.view.descriptor.declared),
	);
	/** The versions the page reads its tables at, from its facts: facts read again at newer versions (the status bar's
	 *  Refresh) mount the dock afresh on them, so every panel reads the newer versions together and none keeps an answer
	 *  of the older ones. */
	const reading = $derived(readingOf(data.facts));

	// Moving between versions of the dataset shown, by its history, the way back or the browser's Back, is the reader's
	// own as a Refresh is: every panel reads the other versions, and they keep their search, their page and their row.
	beforeNavigate(({ to }) => {
		if (to?.params?.['id'] === id && to.url.searchParams.get(AS_OF) !== data.asof)
			versionsRead.refreshing(id);
	});
	afterNavigate(() => versionsRead.refreshDone(id));

	/** The descriptor read the load makes: at the versions of the facts it read (`./+layout.ts`). */
	const descriptorRead = () => datasetView(id, versionsOf(datasetFacts(id).current ?? null));

	/** Read the dataset again at its tables' latest versions, asked for explicitly (`?latest=true`, so the replica that
	 *  answers asks the catalog first, and so does every later read of the dataset in this page life,
	 *  `refreshFactsAtLatest`): its facts and, where it has one, its descriptor here, so a failure is the status
	 *  bar's to say and the page stays as it was, then the loads, which take what was just read: each is read once. */
	async function refresh(): Promise<void> {
		await refreshFactsAtLatest(id);
		// Read as of an older version, the page's Refresh is the way back to the latest: its address names it no more.
		if (data.asof !== null) return openAsOf(page.url, id, null);
		// Read at the versions the load names, the facts just read: the load takes it.
		if (datasetFacts(id).current?.stamped) await descriptorRead().refresh();
		// The open this brings is the Refresh's: it keeps what the reader had (`#lib/api/reading.ts`).
		versionsRead.refreshing(id);
		try {
			await versionsRead.asRead(id, invalidateAll);
		} finally {
			versionsRead.refreshDone(id);
		}
	}

	/** Make the load's reads again, whichever of them failed, and load the page on what they answer. A failure of theirs
	 *  is the load's to say, and not its caller's. */
	async function tryAgain(): Promise<void> {
		const facts = data.asof === null ? datasetFacts(id) : factsAsOf({ id, asof: data.asof });
		try {
			await facts.refresh();
			if (facts.current?.stamped) await datasetView(id, versionsOf(facts.current)).refresh();
		} finally {
			await invalidateAll();
		}
	}
</script>

{#if data.failure !== null && data.unanswered}
	<div class="flex flex-col items-start p-6">
		<h1 class="sr-only">{name}</h1>
		<LoadFailure
			what="This dataset cannot be shown right now."
			hint="Try again. If it keeps failing, the viewer may be down or busy."
			detail={data.failure}
			status={0}
			onretry={() => void tryAgain().catch(() => {})}
		/>
	</div>
{:else if data.failure !== null && data.asof !== null}
	<!-- The address names a version the dataset cannot be read as of: a table it does not hold, or no version at all. -->
	<div class="mx-auto flex max-w-md flex-col items-center gap-2 p-6 text-center">
		<h1 class="sr-only">{name}</h1>
		<p class="text-sm font-medium" role="alert">
			The address names no version this dataset can be read at.
		</p>
		<p class="text-muted-foreground text-xs break-words">{data.failure}</p>
		<Button variant="secondary" size="sm" onclick={() => void openAsOf(page.url, id, null)}
			>Open the latest</Button
		>
	</div>
{:else if data.failure !== null}
	<div class="flex flex-col gap-2 p-6">
		<h1 class="sr-only">{name}</h1>
		<p class="text-sm" role="alert">
			No dataset <span class="font-mono break-all">{id}</span> that you can see: it does not exist, or
			the lakehouse does not let you read it.
		</p>
		<p class="text-muted-foreground text-xs break-words">{data.failure}</p>
		<a
			class="text-primary text-sm hover:underline"
			href={project === null
				? resolve('/datasets')
				: resolve(`/datasets?${new URLSearchParams({ project })}`)}>All datasets</a
		>
	</div>
{:else if data.gone && data.asof !== null}
	<!-- What the address names is gone, or a version that goes with it: the dataset is there at its latest. -->
	<h1 class="sr-only">{name}</h1>
	<VersionGoneNote
		gone={versionGone.of(data.id, data.asof)}
		onlatest={() => void openAsOf(page.url, id, null)}
	/>
{:else if data.gone && data.facts}
	<!-- The versions the facts name are gone: the page offers the bar's Refresh, which reads the latest. -->
	<h1 class="sr-only">{name}</h1>
	<VersionGoneNote gone={versionGone.of(data.id, reading)} />
	{#key data.id}
		<DatasetStatus dataset={data.id} facts={data.facts} onrefresh={refresh} />
	{/key}
{:else if data.view !== null || isPlain}
	<!-- Another dataset mounts its dock afresh: no panel's state or late answer outlives the dataset it was
	     read for, and the dataset's own layout is restored for it. So does one described, described anew or cleared on
	     its page, whose panels are fed otherwise now. -->
	{#key `${data.id}\n${isPlain}\n${described}\n${reading}`}
		<DatasetScope opened={data}>
			{@render children()}
		</DatasetScope>
	{/key}
	{#if data.facts}
		{#key data.id}
			<DatasetStatus dataset={data.id} facts={data.facts} onrefresh={refresh} />
		{/key}
	{/if}
{/if}
