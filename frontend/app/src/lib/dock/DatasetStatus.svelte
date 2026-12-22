<script lang="ts">
	/**
	 * What a dataset's page says at its foot, in the shell's status bar (`#lib/shell/status-bar.svelte.ts`): whether the
	 * dataset is described and by what, how many tables the page reads and that their versions are pinned (every panel
	 * reads each table at the version the page opened at, `#lib/api/reading.ts`), and, when a table has moved on past it,
	 * that a newer version exists, or, when a read met a version cleanup removed, that it is gone, with Refresh. Refresh reads the
	 * dataset's facts again (each table at its latest version, `GET /api/datasets/{id}`), which remounts the dock on them
	 * (`routes/datasets/[id]/+layout.svelte`), so every panel reads the newer versions together, as the reader left it
	 * (`#lib/plain/plain.svelte.ts`, `#lib/dock/open-dataset.ts`); one that fails says why in the bar, and one that lands
	 * moves the focus from the Refresh that went to the tables' segment. The newer versions are asked for by
	 * `NewerVersions` while the page is visible. A page read as of an older version (`./as-of.ts`) says so in their place,
	 * with the way back to the latest, which is what Refresh does there: it is never told that a newer one exists, since
	 * that is why it was opened. Renders nothing in place: its segments are the bar's, drawn by the shell
	 * from the values handed over (`#lib/shell/shown.svelte.ts`).
	 */
	import { tick } from 'svelte';
	import { Button } from '@ui-kit/core/button';
	import { History, RefreshCw } from '@lucide/svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import { statusBar } from '#lib/shell/status-bar.svelte.ts';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { failureText } from '#lib/failure.ts';
	import DescriptionStatus from '#lib/describe/DescriptionStatus.svelte';
	import { readingOf } from '#lib/api/reading.ts';
	import { versionGone, type GoneVersion } from '#lib/api/version-gone.svelte.ts';
	import { NewerVersions, type LatestTables } from './newer-versions.svelte.ts';
	import { pageRefresh } from './page-refresh.svelte.ts';
	import { readLog } from '#lib/api/read-log.svelte.ts';
	import { lastRead, listReads, type Listed } from '#lib/read-list/list.ts';
	import { dockControl } from './dock-control.svelte.ts';
	import { readTime } from './panel-footer.ts';
	import { asOfText, goneText, newerTables, newerText, tablesText } from './status.ts';
	import TablesAndVersions from './TablesAndVersions.svelte';

	let {
		dataset,
		facts,
		onrefresh,
	}: {
		dataset: string;
		facts: DatasetFacts;
		onrefresh: () => Promise<void>;
	} = $props();

	// One per dataset: the layout mounts this afresh for another dataset.
	// svelte-ignore state_referenced_locally
	const versions = new NewerVersions(dataset);
	$effect(() => versions.start());
	$effect(() => pageRefresh.offer(refresh));

	/** Why the last Refresh did not land, until the next. */
	let failure = $state<string | null>(null);

	/** The page's one Refresh, which a panel whose version is gone presses too (`./page-refresh.svelte.ts`). */
	async function refresh(): Promise<void> {
		pageRefresh.refreshing = true;
		failure = null;
		try {
			await onrefresh();
			versions.moved();
		} catch (err) {
			failure = failureText(err);
			return;
		} finally {
			pageRefresh.refreshing = false;
		}
		// The Refresh pressed is gone with the notice: the focus goes to what the page now reads.
		await tick();
		document.querySelector<HTMLElement>('[data-status-segment="tables"]')?.focus();
	}

	$effect(() =>
		pageActions.offer(() => {
			const behind =
				facts.as_of != null ||
				newerTables(facts.tables, versions.latest ?? {}).length > 0 ||
				versionGone.of(dataset, readingOf(facts)) !== null;
			return [
				{
					key: 'refresh',
					title: facts.as_of ? 'Back to the latest versions' : 'Refresh to the newest versions',
					icon: RefreshCw,
					unavailable: pageRefresh.refreshing
						? 'the page is being refreshed'
						: behind
							? undefined
							: 'no newer version of a table is known',
					run: () => void refresh(),
				},
				{
					key: 'check',
					title: 'Check for newer versions',
					icon: History,
					unavailable: versions.checking ? 'a check is under way' : undefined,
					run: () => void versions.checkNow(),
				},
			];
		}),
	);

	/** Who hands the shell its part: this instance (`#lib/shell/shown.svelte.ts`). */
	const owner = {};

	/** What the bar draws, as plain values. */
	interface Said {
		facts: DatasetFacts;
		latest: LatestTables | null;
		/** A version the page reads at that cleanup removed, as a read of the page met it. */
		gone: GoneVersion | null;
		refreshing: boolean;
		/** Whether the check of newer versions is in flight. */
		checking: boolean;
		failure: string | null;
		/** The last read that ended, once the page has stopped reading. */
		read: Listed | null;
	}

	/** The last read, told once the reads around it have ended, so the bar does not flicker through a page's opening. */
	let settled = $state.raw<Listed | null>(null);
	$effect(() => {
		const reads = readLog.reads.filter((r) => r.dataset === null || r.dataset === dataset);
		if (reads.some((r) => r.state === 'running')) return;
		const timer = setTimeout(() => (settled = lastRead(listReads(reads))), 250);
		return () => clearTimeout(timer);
	});

	$effect(() =>
		statusBar.show(owner, bar, {
			facts,
			latest: versions.latest,
			gone: versionGone.of(dataset, readingOf(facts)),
			refreshing: pageRefresh.refreshing,
			checking: versions.checking,
			failure,
			read: settled,
		} satisfies Said),
	);
</script>

{#snippet bar(said: Said)}
	{#snippet tableList(close: () => void)}
		<TablesAndVersions
			facts={said.facts}
			latest={said.latest}
			checking={said.checking}
			oncheck={() => void versions.checkNow()}
			onclose={close}
		/>
	{/snippet}
	{@const asOf = said.facts.as_of}
	{@const newer = newerTables(said.facts.tables, said.latest ?? {})}
	{@const count = tablesText(said.facts)}
	<DescriptionStatus facts={said.facts} />
	<StatusSegment
		detail={tableList}
		wide
		detailLabel="Tables and versions"
		label={count}
		segment="tables"
		busy={said.checking}>{count}</StatusSegment
	>
	{#if said.failure}
		<StatusSegment tone="destructive" shrink
			><span class="min-w-0 truncate" role="alert" title={said.failure}
				>Refresh failed: {said.failure}</span
			></StatusSegment
		>
	{/if}
	{#if said.gone}
		{@const text = goneText(said.gone)}
		<StatusSegment tone="destructive" shrink>
			<span class="min-w-0 truncate" role="alert" title={text}>{text}</span>
			<Button
				class="shrink-0"
				size="xs"
				variant="secondary"
				disabled={said.refreshing}
				onclick={() => void refresh()}>{said.refreshing ? 'Refreshing…' : 'Refresh'}</Button
			>
		</StatusSegment>
	{:else if asOf}
		{@const text = asOfText(asOf)}
		<!-- Read at an old version on purpose: what is newer is in the tables' detail, and nothing asks for a Refresh. -->
		<StatusSegment tone="accent" shrink segment="as-of">
			<span class="text-foreground min-w-0 truncate" title={text}>{text}</span>
			<Button
				class="shrink-0"
				size="xs"
				variant="secondary"
				disabled={said.refreshing}
				onclick={() => void refresh()}
				>{said.refreshing ? 'Opening the latest…' : 'Back to the latest'}</Button
			>
		</StatusSegment>
	{:else if newer.length > 0}
		{@const text = newerText(newer)}
		<StatusSegment tone="warning" shrink>
			<span class="min-w-0 truncate" title={text}>{text}</span>
			<Button
				class="shrink-0"
				size="xs"
				variant="secondary"
				disabled={said.refreshing}
				onclick={() => void refresh()}>{said.refreshing ? 'Refreshing…' : 'Refresh'}</Button
			>
		</StatusSegment>
	{/if}
	{#if said.read}
		{@const last = said.read}
		{@const took = readTime(last.ms ?? 0)}
		{@const cut = last.cut.length > 0}
		<!-- Shown to the eye alone as it changes: the bar's region is polite, and every read said aloud would talk over the
		     reader. Its name says the whole when it is reached. -->
		<span class="ml-auto flex h-full" aria-live="off">
			<StatusSegment
				tone={last.state === 'failed' ? 'destructive' : cut ? 'warning' : null}
				segment="reads"
				label="Last read: {last.door.name}, {last.state === 'failed' ? 'failed' : took}{cut
					? ', cut by a bound'
					: ''}. Open the Reads panel"
				onpress={() => dockControl.focus('reads')}
			>
				<span class="text-foreground">{last.door.name}</span>
				<span class="tabular-nums"
					>{last.state === 'failed' ? 'failed' : took}{cut ? ', cut' : ''}</span
				>
			</StatusSegment>
		</span>
	{/if}
{/snippet}
