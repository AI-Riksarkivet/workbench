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
	 * `NewerVersions` while the page is visible. Renders nothing in place: its segments are the bar's, drawn by the shell
	 * from the values handed over (`#lib/shell/shown.svelte.ts`).
	 */
	import { tick } from 'svelte';
	import { Button } from '@ui-kit/core/button';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import { statusBar } from '#lib/shell/status-bar.svelte.ts';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { formatDateTime } from '#lib/dates.ts';
	import { failureText } from '#lib/failure.ts';
	import DescriptionStatus from '#lib/describe/DescriptionStatus.svelte';
	import { readingOf } from '#lib/api/reading.ts';
	import { versionGone, type GoneVersion } from '#lib/api/version-gone.svelte.ts';
	import { NewerVersions, type LatestTables } from './newer-versions.svelte.ts';
	import { pageRefresh } from './page-refresh.svelte.ts';
	import { goneText, isNewer, isRemade, newerTables, newerText, tablesText } from './status.ts';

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
	}

	$effect(() =>
		statusBar.show(owner, bar, {
			facts,
			latest: versions.latest,
			gone: versionGone.of(dataset, readingOf(facts)),
			refreshing: pageRefresh.refreshing,
			checking: versions.checking,
			failure,
		} satisfies Said),
	);
</script>

{#snippet bar(said: Said)}
	{#snippet tableList()}
		{@const tables = Object.entries(said.facts.tables).sort(([a], [b]) => a.localeCompare(b))}
		<p>
			Every panel of this page keeps reading each table at the version below, so what it shows does
			not change while you work. When a table is written again, the bar says so and offers Refresh,
			which brings every panel to the newest versions together. Checking for them moves nothing.
		</p>
		<ul class="flex flex-col gap-0.5" aria-label="Tables and versions">
			{#each tables as [name, info] (name)}
				{@const latest = said.latest?.[name] ?? null}
				<li class="flex justify-between gap-3">
					<span class="text-foreground min-w-0 truncate font-mono" title={name}>{name}</span>
					<span class="shrink-0 tabular-nums">
						version {info.version}{#if latest && isNewer(latest, info)}, {isRemade(latest, info)
								? `made again, now version ${latest.version}`
								: `newer ${latest.version}`}
							{`written ${formatDateTime(latest.committed_at)}`}{/if}
					</span>
				</li>
			{/each}
		</ul>
		<!-- Unavailable while a check is in flight, never `disabled`, which would drop the focus out of the popover. -->
		<Button
			class="self-start aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
			size="xs"
			variant="outline"
			aria-disabled={said.checking}
			onclick={() => void versions.checkNow()}
			>{said.checking ? 'Checking for newer versions…' : 'Check for newer versions'}</Button
		>
	{/snippet}
	{@const newer = newerTables(said.facts.tables, said.latest ?? {})}
	{@const count = tablesText(said.facts)}
	<DescriptionStatus facts={said.facts} />
	<StatusSegment
		detail={tableList}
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
				variant="outline"
				disabled={said.refreshing}
				onclick={() => void refresh()}>{said.refreshing ? 'Refreshing…' : 'Refresh'}</Button
			>
		</StatusSegment>
	{:else if newer.length > 0}
		{@const text = newerText(newer)}
		<StatusSegment tone="warning" shrink>
			<span class="min-w-0 truncate" title={text}>{text}</span>
			<Button
				class="shrink-0"
				size="xs"
				variant="outline"
				disabled={said.refreshing}
				onclick={() => void refresh()}>{said.refreshing ? 'Refreshing…' : 'Refresh'}</Button
			>
		</StatusSegment>
	{/if}
{/snippet}
