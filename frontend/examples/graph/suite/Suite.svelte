<script lang="ts">
	/**
	 * What an outside app may do with a graph that the example does not, for the browser suite: two graphs on a page, one of
	 * them held in memory with nothing to ask it, and the other gone at a press. The page never starts the design system's
	 * appearance, so each is also a graph in an app that knows nothing of it.
	 */
	import { GraphActs, GraphState, GraphView, type GraphPart } from '@workbench/graph';

	const letters: GraphPart = {
		nodes: { length: 3, id: ['a', 'b', 'c'], name: ['Alpha', 'Beta', 'Gamma'], type: ['', '', ''] },
		edges: { length: 2, source: ['a', 'b'], target: ['b', 'c'] },
	};
	const graphs = [
		{ name: 'Held', graph: new GraphState() },
		{
			name: 'Asked',
			graph: new GraphState({
				expand: ({ id }) =>
					Promise.resolve({
						part: {
							nodes: { length: 1, id: ['d'], name: ['Delta'], type: [''] },
							edges: { length: 1, source: [id], target: ['d'] },
						},
						more: 0,
					}),
				paths: () => Promise.reject(new Error('There are no paths today.')),
			}),
		},
	];
	for (const { graph } of graphs) graph.open(letters);
	let gone = $state(false);
	let picked = $state<string[]>([]);
</script>

<main class="bg-background text-foreground flex h-dvh flex-col gap-2 p-2">
	<p>
		<button onclick={() => (gone = true)}>Close the one asked</button>
		<output aria-label="Picked">{picked.join(' ')}</output>
	</p>
	<div class="flex min-h-0 flex-1 gap-2">
		{#each graphs as { name, graph } (name)}
			{#if name === 'Held' || !gone}
				<section class="flex min-w-0 flex-1 flex-col" aria-label={name}>
					<div class="h-8 shrink-0 px-2">
						{#if graph.selected}<GraphActs {graph} id={graph.selected} />{/if}
					</div>
					<div class="relative min-h-0 flex-1">
						<GraphView
							{graph}
							what="the graph {name.toLowerCase()}"
							pick={{
								does: 'Select it, and write it down',
								run: (id) => (picked = [...picked, `${name}:${id}`]),
							}}
						/>
					</div>
				</section>
			{/if}
		{/each}
	</div>
</main>
