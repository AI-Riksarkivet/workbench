<script lang="ts">
	/**
	 * The paths found between two nodes, in words and one of them followed: chosen here it is lit in the graph, its nodes
	 * numbered in order and the rest dimmed, and its rows are listed. It says how many there are of which these are the most
	 * related, that none was found within the bound, or why the search stopped.
	 */
	import { counted } from '#lib/dock/panel-footer.ts';
	import GraphAside from './GraphAside.svelte';
	import { pathSentence, pathSteps } from './graph-parts.ts';
	import type { GraphSteps } from './graph-steps.svelte.ts';
	import Sayings from './Sayings.svelte';

	let { steps, onfollow }: { steps: GraphSteps; onfollow: (index: number) => void } = $props();

	const paths = $derived(steps.paths);
	const listed = $derived(
		paths?.routes.map((route) => {
			const taken = pathSteps(paths.part, route);
			return { taken, sentence: pathSentence(taken) };
		}) ?? [],
	);
</script>

{#if paths}
	<GraphAside
		title="{steps.nameOf(paths.from)} to {steps.nameOf(paths.to)}"
		closes="the paths"
		onclose={() => steps.closePaths()}
	>
		<p class="text-muted-foreground mt-1 text-xs" role="status">
			{#if paths.cut !== null}
				Not found in time: {paths.cut}.
			{:else if paths.steps === null}
				None within {paths.mostSteps} steps.
			{:else}
				{counted(paths.total, 'shortest path')}, {counted(paths.steps, 'step')}{paths.total === 1
					? ''
					: ' each'}{paths.total > listed.length
					? `; the ${listed.length} most related are listed`
					: ''}.
			{/if}
		</p>
		{#if listed.length > 0}
			<ol class="mt-3 flex flex-col gap-1" aria-label="Paths">
				{#each listed as { taken, sentence }, i (i)}
					{@const followed = steps.followed === i}
					<li>
						<button
							type="button"
							aria-pressed={followed}
							aria-label="Path {i + 1}: {sentence}"
							onclick={() => onfollow(i)}
							class={[
								'focus-visible:ring-ring w-full rounded-md px-2.5 py-1.5 text-left text-xs leading-relaxed outline-none focus-visible:ring-2',
								followed ? 'bg-secondary active-mark' : 'hover:bg-accent',
							]}
						>
							<span class="text-foreground">{taken[0]?.from}</span>
							{#each taken as step, j (j)}
								{@const arrow = step.forward ? '→' : '←'}
								<span class="text-muted-foreground"
									>{` ${arrow} ${step.relation || 'relates to'} ${arrow} `}</span
								><span class="text-foreground">{step.to}</span>
							{/each}
						</button>
						{#if followed && taken.some((step) => step.said.length > 0)}
							<!-- What each step's relationship says, where its description does: often all that tells them apart. -->
							<ol
								class="border-border my-2 ml-2 flex flex-col gap-2 border-l pl-3"
								aria-label="Its steps"
							>
								{#each taken as step, j (j)}
									<li class="text-xs">
										<span class="text-muted-foreground"
											>{j + 1}. {step.forward ? step.from : step.to} → {step.forward
												? step.to
												: step.from}</span
										>
										<Sayings said={step.said} most={3} class="text-foreground break-words" />
									</li>
								{/each}
							</ol>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
	</GraphAside>
{/if}
