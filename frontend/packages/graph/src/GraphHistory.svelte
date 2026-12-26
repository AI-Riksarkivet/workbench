<script lang="ts">
	/**
	 * A step back on a graph and forward again, on the graph itself beside its zoom, there once a step was taken. They are
	 * called what a browser calls them, since they lead to another drawing and change nothing of the data, and each says
	 * what was done at the step it passes. By keys while the graph has the focus (`./graph-keys.ts`).
	 */
	import { ArrowLeft, ArrowRight } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { keyText } from '@workbench/keys';
	import type { GraphKeys } from './graph-keys.ts';
	import type { GraphState } from './graph-state.svelte.ts';

	let {
		graph,
		what,
		keys,
		worded,
		onspent,
	}: {
		graph: GraphState;
		/** What the graph is called, which tells its steps from those of another on the page. */
		what: string;
		keys: GraphKeys;
		/** Whether there is room for the arrows' words. */
		worded: boolean;
		/** The arrow pressed leads no further and turned itself off, and lets go of the focus: whether a key pressed it. */
		onspent: (byKey: boolean) => void;
	} = $props();

	const ways = $derived([
		{ way: 'back', word: 'Back', past: 'before', did: graph.behind, icon: ArrowLeft },
		{ way: 'forward', word: 'Forward', past: 'after', did: graph.ahead, icon: ArrowRight },
	] as const);

	function press(way: 'back' | 'forward', event: MouseEvent): void {
		graph[way]();
		if ((way === 'back' ? graph.behind : graph.ahead) === null) onspent(event.detail === 0);
	}
</script>

{#if graph.behind !== null || graph.ahead !== null}
	<div
		class="over-canvas pointer-events-auto flex shrink-0 items-center gap-0.5"
		role="group"
		aria-label="Steps on {what}"
		data-over-canvas
	>
		<Tooltip.Provider>
			{#each ways as { way, word, past, did, icon: Icon } (way)}
				{@const says = did === null ? word : `${word}: ${past} ${did}`}
				<Tooltip.Root disabled={did === null} disableCloseOnTriggerClick>
					<Tooltip.Trigger>
						{#snippet child({ props })}
							<Button
								{...props}
								variant="ghost"
								size={worded ? 'xs' : 'icon-xs'}
								aria-label={says}
								disabled={did === null}
								onclick={(event) => press(way, event)}
							>
								{#if way === 'back'}<Icon />{/if}
								{#if worded}{word}{/if}
								{#if way === 'forward'}<Icon />{/if}
							</Button>
						{/snippet}
					</Tooltip.Trigger>
					<Tooltip.Content class="max-w-72 text-xs">
						{says} ({keyText(keys[way])})
					</Tooltip.Content>
				</Tooltip.Root>
			{/each}
		</Tooltip.Provider>
	</div>
{/if}
