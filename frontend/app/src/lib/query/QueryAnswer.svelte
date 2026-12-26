<script lang="ts">
	/**
	 * What the query last run answered, under its editor: a page of its rows or, where they name nodes of the graph and the
	 * reader has it drawn, the graph they name (`./drawing.svelte.ts`), whose nodes are picked, expanded and walked between
	 * as the Graph panel's are. Else why there is no answer, or what to do for one.
	 */
	import { CircleStop, Network, RotateCw, SearchX, SquareTerminal } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Empty from '@ui-kit/core/empty';
	import type { Asked, QueryPlace } from '#lib/api/query.api.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { readTime } from '#lib/dock/panel-footer.ts';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';
	import SearchRowsPanel from '#lib/explore/components/search-rows-panel.svelte';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';
	import DrawnGraph from '#lib/graph/DrawnGraph.svelte';
	import { typeLook } from '#lib/graph/node-types.ts';
	import { GraphPaths } from '@workbench/graph';
	import { ANSWER } from './drawing.svelte.ts';
	import { headed, type Failure } from './failure-words.ts';
	import type { QueryConsole } from './query.svelte.ts';
	import QueryFailure from './QueryFailure.svelte';
	import ResultTable from './ResultTable.svelte';

	let { q, onplace }: { q: QueryConsole; onplace: (at: QueryPlace) => void } = $props();

	const outcome = $derived(q.outcome);
	const running = $derived(q.running !== null);
	const drawing = $derived(q.drawing);

	/** The selection whose rows are listed, by its name, where they are listed from here. */
	const listed = $derived(
		dockControl.maximized === 'query' && drawing.listing && explore.mapSelection?.of === 'graph'
			? explore.mapSelection.what
			: null,
	);

	/** A query on one line, with the values it ran with. */
	const inShort = ({ text, parameters }: Asked): string =>
		[
			text.replace(/\s+/g, ' ').trim(),
			...Object.entries(parameters).map(([name, { value }]) => `$${name} = ${value}`),
		].join(' · ');

	/** Have the Graph panel open a node of the answer, whose rows are listed as those of a node picked there are. */
	function openInGraph(id: string): void {
		graphExplorer.open(q.dataset, id);
		graphExplorer.listEntity(id);
		dockControl.focus('graph');
	}

	const START = {
		sql: { title: 'Ask the tables a question', of: 'tables' },
		cypher: { title: 'Ask the graph a question', of: 'graph' },
	};
</script>

{#snippet problem(what: string, { detail }: Failure, again: (() => void) | null)}
	<div class="flex items-center gap-2 px-3 py-1.5 text-xs" role="alert">
		<span class="text-destructive-ink shrink-0 font-medium">{what}.</span>
		<span class="text-muted-foreground min-w-0 truncate" title={detail}>{detail}</span>
		{#if again !== null}
			<Button variant="secondary" size="xs" class="ml-auto" onclick={again}>
				<RotateCw /> Try again
			</Button>
		{/if}
	</div>
{/snippet}

<!-- The query that what stands under this came of, once what is written is another. -->
{#snippet earlier(word: string, asked: Asked)}
	{#if q.edited}
		<div class="text-muted-foreground flex min-w-0 shrink-0 items-center gap-2 px-3 py-1.5 text-xs">
			<span class="shrink-0">{word}</span>
			<code class="text-foreground min-w-0 truncate font-mono" title={asked.text}
				>{inShort(asked)}</code
			>
		</div>
	{/if}
{/snippet}

{#snippet note(Icon: typeof SearchX, title: string, about: string)}
	<div class="grid h-full place-items-center">
		<Empty.Root size="sm">
			<Empty.Header>
				<Empty.Media variant="icon"><Icon /></Empty.Media>
				<Empty.Title>{title}</Empty.Title>
				{#if about !== ''}<Empty.Description>{about}</Empty.Description>{/if}
			</Empty.Header>
		</Empty.Root>
	</div>
{/snippet}

<!-- It stands before it has words, so that a screen reader says them as they come. -->
<p class="sr-only" role="status">
	{outcome?.is === 'cancelled' ? `Cancelled after ${readTime(outcome.ms)}` : ''}
</p>
{#if outcome?.is === 'answered'}
	<div class="flex h-full min-h-0 flex-col">
		{@render earlier('Answers', outcome.asked)}
		{#if q.unturned !== null}{@render problem(headed(q.unturned), q.unturned, null)}{/if}
		{#if q.drawable && drawing.failure !== null}
			{@render problem('The answer could not be drawn', drawing.failure, () => void q.draw())}
		{/if}
		<div class="cut-lines min-h-0 flex-1 overflow-auto">
			{#if q.drawn && q.drawable}
				{#if drawing.answer === null}
					<div
						class="text-muted-foreground grid h-full place-items-center p-6 text-sm"
						role="status"
					>
						Drawing the graph…
					</div>
				{:else}
					<div
						class={[
							'flex h-full min-h-72 transition-opacity duration-(--duration-fast)',
							running && 'opacity-60',
						]}
						aria-busy={running}
					>
						<!-- The paths found stand beside the graph where there is room, else under it: the width measured is
						     this box's own. -->
						<div class="@container flex min-w-0 flex-1">
							<div class="flex min-w-0 flex-1 flex-col @2xl:flex-row">
								<div class="relative min-h-72 min-w-0 flex-1">
									<DrawnGraph
										graph={drawing.steps}
										look={typeLook}
										what="the answer’s graph"
										empty="The answer names nothing to draw."
										undrawn="The graph is drawn with WebGPU. Its rows are shown as a table."
										acts={[{ title: 'Open in the Graph panel', icon: Network, run: openInGraph }]}
										onselect={(id) => drawing.listRows([id], drawing.steps.nameOf(id))}
										onrows={(ids, what) => drawing.listRows(ids, what)}
									/>
								</div>
								<GraphPaths
									graph={drawing.steps}
									onfollow={(ids, what) => drawing.listRows(ids, what)}
								/>
							</div>
						</div>
						{#if listed !== null}
							<!-- Maximized, the panel stands in for its page and lists the rows itself, in the drawing's height. -->
							<div class="border-border w-96 max-w-[40%] shrink-0 [contain:size] border-l">
								<SearchRowsPanel
									title={listed === ANSWER ? 'The query’s answer' : listed}
									empty="No row mentions it."
									onClose={() => explore.dismissMapSelection()}
								/>
							</div>
						{/if}
					</div>
				{/if}
			{:else}
				<ResultTable page={outcome.page} stale={running} />
				{#if outcome.page.total === 0}
					<div class="py-10">{@render note(SearchX, 'No row answers this query', '')}</div>
				{/if}
			{/if}
		</div>
	</div>
{:else if running}
	<div class="text-muted-foreground grid h-full place-items-center p-6 text-sm">
		The rows are shown here once it ends
	</div>
{:else if outcome?.is === 'failed' && outcome.failure.status === 410}
	<VersionGoneNote />
{:else if outcome?.is === 'failed'}
	{@render earlier('No answer to', outcome.asked)}
	<QueryFailure
		text={outcome.asked.text}
		failure={outcome.failure}
		onplace={q.edited ? null : onplace}
	/>
{:else if outcome?.is === 'cancelled'}
	{@render note(
		CircleStop,
		`Cancelled after ${readTime(outcome.ms)}`,
		'The query was stopped, and nothing it read is kept.',
	)}
{:else if q.outdated}
	{@render note(
		SquareTerminal,
		'The dataset was read again',
		'What was shown was of older versions. Run the query again for the newer ones.',
	)}
{:else}
	{@const { title, of } = START[q.language]}
	{@render note(
		SquareTerminal,
		title,
		q.exemplary
			? `The query above is made of this dataset’s own ${of}: run it as it is, or change it.`
			: 'What the query above answers is shown here.',
	)}
{/if}
