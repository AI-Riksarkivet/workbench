<script lang="ts">
	/**
	 * A table's history as a timeline, newest first: when each version was written, what it did and how many rows it left,
	 * who wrote it where the source is a lakehouse, and the tags that name it. The version the page reads is marked. A
	 * version, or a tag, opens the dataset as it was then (`./as-of.ts`), the newest at the latest. Read-only: nothing here
	 * makes, moves or restores anything.
	 */
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { Tag } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { tableHistory, type HistoryVersion } from '#lib/api/datasets.api.ts';
	import type { TableAt } from '#lib/api/reading.ts';
	import { formatMoment } from '#lib/dates.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import Subject from '#lib/identity/Subject.svelte';
	import { pageRefresh } from './page-refresh.svelte.ts';
	import { AS_OF, asOfQuery, asOfTag, asOfVersion, openAsOf } from './as-of.ts';
	import { doneText, rowsText, unreadableText } from './history-words.ts';

	let {
		dataset,
		table,
		reads,
		onopen,
	}: {
		dataset: string;
		table: string;
		/** The version the page reads the table at. */
		reads: TableAt | null;
		/** A version was chosen: what holds the history closes. */
		onopen?: () => void;
	} = $props();

	/** The page's address read as of `asof`. */
	const addressAt = (asof: string | null): string =>
		`${resolve('/datasets/[id]', { id: encodeURIComponent(dataset) })}${asOfQuery(page.url, asof)}`;
	/** What each page after the newest is asked for by, in order. */
	let asked = $state.raw<string[]>([]);
	const pages = $derived(
		[null, ...asked].map((from) => tableHistory({ dataset, table, page: from })),
	);
	const answers = $derived(pages.flatMap((read) => (read.current ? [read.current] : [])));
	const failed = $derived(pages.find((read) => read.error && !read.current));
	const first = $derived(answers[0]);
	const versions = $derived(answers.flatMap((answer) => answer.versions));
	const unread = $derived(answers.flatMap((answer) => answer.unreadable));
	const more = $derived(answers.at(-1)?.next_page ?? null);
	const reading = $derived(answers.length < pages.length && !failed);

	const tagsOf = (version: number): string[] =>
		(first?.tags ?? []).filter((tag) => tag.version === version).map((tag) => tag.name);
	/** The tags of versions further back than those listed. */
	const older = $derived(
		(first?.tags ?? []).filter((tag) => !versions.some((entry) => entry.version === tag.version)),
	);
	const isRead = (entry: HistoryVersion): boolean =>
		reads !== null && entry.version === reads.version && entry.committed_at === reads.committed_at;
	/** Where a version opens: the newest at the latest, so the page follows the table on again. */
	const opens = (entry: HistoryVersion): string | null =>
		entry === versions[0] ? null : asOfVersion(table, entry);

	/** Followed here rather than by the router, which knows nothing of a popped-out window's links. */
	function follow(event: MouseEvent, asof: string | null): void {
		if (event.metaKey || event.ctrlKey || event.shiftKey) return;
		event.preventDefault();
		onopen?.();
		// The page follows the latest already, so its address would not move: the newest is what its Refresh reads.
		if (asof === null && !page.url.searchParams.has(AS_OF)) pageRefresh.run();
		else void openAsOf(page.url, dataset, asof);
	}
</script>

{#snippet tagLink(name: string, version: number | null)}
	<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved in `addressAt` -->
	<a
		href={addressAt(asOfTag(table, name))}
		data-sveltekit-preload-data="off"
		onclick={(event) => follow(event, asOfTag(table, name))}
		title="Open the dataset as of the tag {name}"
		class="border-border-strong text-foreground hover:bg-accent focus-visible:ring-ring inline-flex max-w-full items-center gap-1 rounded-xs border px-1.5 py-0.5 text-xs outline-none focus-visible:ring-2"
		><Tag class="size-3 shrink-0" aria-hidden="true" /><span class="truncate">{name}</span
		>{#if version !== null}<span class="text-muted-foreground shrink-0">version {version}</span
			>{/if}</a
	>
	<!-- eslint-enable svelte/no-navigation-without-resolve -->
{/snippet}

<section class="flex min-h-0 flex-col" aria-label="History of {table}">
	{#if failed && !first}
		<ReadFailure
			what="The versions could not be listed."
			error={failed.error}
			onretry={() => void failed.refresh().catch(() => {})}
		/>
	{:else if !first}
		<p class="text-muted-foreground p-3" role="status">Reading the versions…</p>
	{:else}
		<ol class="min-h-0 flex-1 overflow-auto py-1" aria-label="Versions of {table}, newest first">
			{#each versions as entry, i (entry.version)}
				{@const now = isRead(entry)}
				{@const tags = tagsOf(entry.version)}
				<li class="relative pl-7">
					<!-- The line of time, from the newest down, and the version's mark on it. -->
					<span
						class={[
							'bg-border absolute left-3.5 w-px',
							i === 0 ? 'top-4' : 'top-0',
							i === versions.length - 1 && more === null ? 'h-4' : 'bottom-0',
						]}
						aria-hidden="true"
					></span>
					<span
						class={[
							'absolute top-3 left-[11px] size-[7px] rounded-full',
							now ? 'bg-primary ring-primary/30 ring-3' : 'bg-muted-foreground',
						]}
						aria-hidden="true"
					></span>
					<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved in `addressAt` -->
					<a
						href={addressAt(opens(entry))}
						data-sveltekit-preload-data="off"
						aria-current={now ? 'true' : undefined}
						onclick={(event) => follow(event, opens(entry))}
						class="hover:bg-accent focus-visible:ring-ring mr-1 block rounded-md px-2 py-1.5 outline-none focus-visible:ring-2 focus-visible:ring-inset"
					>
						<span class="flex items-center gap-2">
							<span class="text-foreground text-sm">{formatMoment(entry.committed_at)}</span>
							<span class="text-muted-foreground ml-auto shrink-0 tabular-nums"
								>{i === 0 ? 'latest, ' : ''}version {entry.version}</span
							>
						</span>
						<span class="text-muted-foreground mt-0.5 block">
							{`${doneText(entry)} · ${rowsText(entry)}${now ? ' · ' : ''}`}{#if now}<span
									class="text-primary">shown now</span
								>{/if}
						</span>
						{#if entry.author !== null || entry.job !== null}
							<span class="text-muted-foreground mt-0.5 flex min-w-0 gap-1">
								{#if entry.author !== null}<span class="shrink-0">by</span><Subject
										value={entry.author}
										class="truncate"
									/>{/if}
								{#if entry.job !== null}<span
										class="min-w-0 truncate"
										title={entry.run_id === null ? undefined : `Run ${entry.run_id}`}
										>{entry.author === null ? 'job' : '· job'} {entry.job}</span
									>{/if}
							</span>
						{:else if first.provenance === 'recorded'}
							<span class="text-muted-foreground mt-0.5 block">Its writer was not recorded</span>
						{/if}
					</a>
					<!-- eslint-enable svelte/no-navigation-without-resolve -->
					{#if tags.length > 0}
						<p class="flex flex-wrap gap-1 px-2 pb-1.5">
							{#each tags as name (name)}{@render tagLink(name, null)}{/each}
						</p>
					{/if}
				</li>
			{/each}
		</ol>
		{#if failed}
			<p class="text-destructive px-3 py-2" role="alert">Older versions could not be listed.</p>
		{/if}
		{#if unread.length > 0}
			<p class="border-border border-t px-3 py-2">{unreadableText(unread)}</p>
		{/if}
		{#if older.length > 0 || first.tags_cut > 0}
			<div class="border-border flex flex-wrap items-center gap-1 border-t px-3 py-2">
				<span>Tagged further back</span>
				{#each older as tag (tag.name)}{@render tagLink(tag.name, tag.version)}{/each}
				{#if first.tags_cut > 0}<span>and {first.tags_cut.toLocaleString()} more</span>{/if}
			</div>
		{/if}
		<div class="border-border flex min-h-9 items-center gap-2 border-t px-3 py-1.5">
			<p class="min-w-0 flex-1">
				{first.provenance === 'recorded'
					? 'Who wrote each version is the lakehouse’s own record.'
					: first.provenance === 'unanswered'
						? 'The lakehouse did not answer who wrote these.'
						: 'This source keeps no record of who wrote a version.'}
			</p>
			{#if more !== null}
				<Button
					size="xs"
					variant="secondary"
					class="shrink-0"
					disabled={reading}
					onclick={() => (asked = [...asked, more])}
					>{reading ? 'Reading…' : 'Older versions'}</Button
				>
			{/if}
		</div>
	{/if}
</section>
