<script lang="ts">
	/**
	 * What a graph offers the page for as long as it is drawn: its keys in the sheet of shortcuts, and its steps and the acts
	 * on the node selected in the command palette. With no graph drawn (an empty one, a browser that cannot) neither
	 * would do anything.
	 */
	import { ArrowLeft, ArrowRight, Focus, Maximize2, Minimize2, Route } from '@lucide/svelte';
	import { graphKeys, type GraphState } from '@workbench/graph';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';
	import { PICKS } from './graph-rows.ts';

	let { graph, what }: { graph: GraphState; what: string } = $props();

	const id = $props.id();
	const keys = $derived(graphKeys(graph, PICKS));

	$effect(() =>
		shortcuts.offer(() => [
			{
				heading: 'The Graph',
				note: 'While the graph has the focus: the arrows go from one to the next, and the others act on the one they are on.',
				items: Object.values(keys),
			},
		]),
	);
	$effect(() =>
		pageActions.offer(() => {
			const { selected } = graph;
			const node = selected !== null && graph.has(selected) ? selected : null;
			const name = node === null ? 'the one selected' : graph.nameOf(node);
			const unavailable = node === null ? `nothing in ${what} is selected` : undefined;
			const expanded = node !== null && graph.expansionOf(node) !== null;
			const act = (run: (node: string) => void) => (): void => {
				if (node !== null) run(node);
			};
			return [
				{
					key: `${id}-expand`,
					title: expanded
						? `Take away the neighbours added around ${name}`
						: `Add the neighbours of ${name} to ${what}`,
					icon: expanded ? Minimize2 : Maximize2,
					shortcut: keys.expand,
					unavailable,
					run: act((node) => void graph.toggle(node)),
				},
				{
					key: `${id}-paths`,
					title: `Find the paths from ${name} to another`,
					icon: Route,
					shortcut: keys.paths,
					unavailable,
					run: act((node) => graph.startPath(node)),
				},
				{
					key: `${id}-narrow`,
					title:
						graph.only === null ? `Show ${name} and its neighbours alone` : `Show all of ${what}`,
					icon: Focus,
					shortcut: keys.narrow,
					unavailable: graph.only === null ? unavailable : undefined,
					run: () => graph.narrow(graph.only === null ? node : null),
				},
				{
					key: `${id}-back`,
					title: `Go back a step on ${what}`,
					icon: ArrowLeft,
					shortcut: keys.back,
					unavailable: graph.behind === null ? 'it stands as it was opened' : undefined,
					run: () => graph.back(),
				},
				{
					key: `${id}-forward`,
					title: `Go forward a step on ${what}`,
					icon: ArrowRight,
					shortcut: keys.forward,
					unavailable: graph.ahead === null ? 'it stands at its last step' : undefined,
					run: () => graph.forward(),
				},
			];
		}),
	);
</script>
