<script lang="ts">
	/** One graph drawn, and beside it what the node selected relates to, or the paths found between two. */
	import {
		GraphActs,
		GraphAside,
		GraphNeighbours,
		GraphPaths,
		GraphState,
		GraphView,
		neighboursOf,
		typeName,
		type TypeIconName,
		type TypeLook,
	} from '@workbench/graph';
	import { source, type Opened } from './server.ts';

	let { opened }: { opened: Opened } = $props();

	// svelte-ignore state_referenced_locally (a page is of one graph)
	const { name, nodes, part } = opened;
	const graph = new GraphState(source);
	graph.open(part);

	const ICONS: Readonly<Record<string, TypeIconName>> = {
		COMPANY: 'organisation',
		HARBOUR: 'place',
		PERSON: 'person',
		SHIP: 'vessel',
	};
	const look = (type: string): TypeLook => ({ name: typeName(type), icon: ICONS[type] ?? 'other' });

	const { shown } = $derived(graph);
	const picked = $derived.by(() => {
		const at = graph.selected === null ? -1 : shown.nodes.id.indexOf(graph.selected);
		return at < 0 ? null : { id: shown.nodes.id[at]!, type: shown.nodes.type[at]! };
	});
	const related = $derived(picked && neighboursOf(shown, picked.id));
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">{name}</h1>
		<p class="text-muted-foreground text-xs tabular-nums">
			{shown.nodes.length.toLocaleString()} of {nodes.toLocaleString()} shown
		</p>
	</header>
	<div class="min-h-0 flex-1 px-2 pb-2">
		<div class="bg-card border-border @container flex h-full overflow-hidden rounded-lg border">
			<section class="relative min-w-0 flex-1" aria-label="Graph">
				<!-- What an edge weighs here, its own words say: the years served, the calls made. -->
				<GraphView {graph} {look} weighed={() => ''} />
			</section>
			{#if graph.paths}
				<GraphPaths {graph} />
			{:else if picked && related}
				<GraphAside
					title={graph.nameOf(picked.id)}
					facts={[look(picked.type).name]}
					onclose={() => (graph.selected = null)}
				>
					<GraphActs {graph} id={picked.id} />
					<GraphNeighbours
						heading="Related here"
						neighbours={related.neighbours.map((each) => ({
							...each,
							icon: look(each.type).icon,
						}))}
						onpick={({ id }) => graph.select(id)}
					/>
				</GraphAside>
			{/if}
		</div>
	</div>
</main>
