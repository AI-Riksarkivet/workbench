<script lang="ts">
	/**
	 * A graph (`@workbench/graph`) as every panel here draws one: while it is drawn, its keys and acts are the page's too
	 * (`./GraphOffers.svelte`), and what a read of it failed with is said in the service's own words.
	 */
	import type { ComponentProps } from 'svelte';
	import { GraphView } from '@workbench/graph';
	import { failureText } from '#lib/failure.ts';
	import GraphOffers from './GraphOffers.svelte';
	import { PICKS, rowsOf } from './graph-rows.ts';

	let {
		graph,
		what = 'the graph',
		undrawn,
		onselect,
		onrows,
		...rest
	}: Omit<
		ComponentProps<typeof GraphView>,
		'over' | 'instead' | 'failed' | 'pick' | 'group' | 'onfollow'
	> & {
		/** What is said in the graph's place, after why, in a browser that cannot draw it. */
		undrawn: string;
		/** A node was picked: its rows are listed. */
		onselect: (id: string) => void;
		/** List the rows of several nodes, called `what`: a narrowed graph's, or a path's. */
		onrows: (ids: readonly string[], what: string) => void;
	} = $props();
</script>

<GraphView
	{graph}
	{what}
	pick={{ does: PICKS, run: onselect }}
	group={rowsOf(onrows)}
	onfollow={onrows}
	failed={failureText}
	{...rest}
>
	{#snippet over()}<GraphOffers {graph} {what} />{/snippet}
	{#snippet instead(reason)}
		<div
			class="flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-sm"
			role="status"
		>
			<span class="text-destructive">{reason}</span>
			<span class="text-muted-foreground">{undrawn}</span>
		</div>
	{/snippet}
</GraphView>
