<script lang="ts">
	/**
	 * The paths found between two nodes, in words and one of them followed: chosen here it is lit in the graph, its nodes
	 * numbered in order and the rest dimmed, and its rows are listed. It says how many there are of which these are the most
	 * related, that none was found within the bound, or why the search stopped.
	 */
	import { X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { pathSentence, pathSteps } from './graph-parts.ts';
	import type { GraphSteps } from './graph-steps.svelte.ts';

	let { steps, onfollow }: { steps: GraphSteps; onfollow: (index: number) => void } = $props();

	const id = $props.id();
	const paths = $derived(steps.paths);
	const listed = $derived(
		paths?.routes.map((route) => {
			const taken = pathSteps(paths.part, route);
			return { taken, sentence: pathSentence(taken) };
		}) ?? [],
	);
</script>

{#if paths}
	<aside
		aria-labelledby="{id}-heading"
		class="border-border bg-card max-h-[45%] w-full shrink-0 overflow-auto border-t p-3 @2xl:max-h-none @2xl:[contain:size] @2xl:w-80 @2xl:border-t-0 @2xl:border-l"
	>
		<div class="flex items-start justify-between gap-2">
			<h2 id="{id}-heading" class="text-foreground text-sm font-semibold break-words">
				{steps.nameOf(paths.from)} to {steps.nameOf(paths.to)}
			</h2>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Close the paths"
				title="Close"
				onclick={() => steps.closePaths()}><X /></Button
			>
		</div>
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
								'focus-visible:ring-ring w-full px-2 py-1.5 text-left text-xs leading-relaxed outline-none focus-visible:ring-2',
								followed
									? 'bg-secondary shadow-[inset_2px_0_0_0_var(--primary)]'
									: 'hover:bg-accent',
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
						{#if followed && taken.some((step) => step.said !== '')}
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
										{#if step.said !== ''}<p class="text-foreground">{step.said}</p>{/if}
									</li>
								{/each}
							</ol>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
	</aside>
{/if}
