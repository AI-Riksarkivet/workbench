<script lang="ts">
	/**
	 * What an outside app may do with the map that the example does not, for the browser suite: two maps of one source on a
	 * page, one of which goes, or (`?unmeasured`) points coloured by a number none of them has. The page never starts the
	 * design system's appearance, so it is also a map in an app that knows nothing of it.
	 */
	import { AtlasMap, AtlasState, type MapPoint } from '@workbench/atlas';
	import { chunked, unmeasured } from './points.ts';

	const numbers = new URL(location.href).searchParams.has('unmeasured');
	const maps = numbers
		? [{ name: 'Map', source: unmeasured }]
		: ['First', 'Second'].map((name) => ({ name, source: chunked }));
	const states = maps.map(() => new AtlasState());
	let gone = $state(false);
	let under = $state.raw<MapPoint | null>(null);
	let picked = $state.raw<string[]>([]);
</script>

<main class="bg-background text-foreground flex h-dvh flex-col gap-2 p-2">
	<p>
		<button onclick={() => (gone = true)}>Close the first</button>
		<output aria-label="Under the pointer">{under?.key ?? 'nothing'}</output>
		<output aria-label="Picked">{picked.join(' ')}</output>
	</p>
	<div class="flex min-h-0 flex-1 gap-2">
		{#each maps as { name, source }, i (name)}
			{#if i > 0 || !gone}
				<section class="min-w-0 flex-1" aria-label={name}>
					<AtlasMap
						{source}
						atlas={states[i]!}
						mode="lasso"
						clearOfLegend={numbers}
						onhover={(point) => (under = point)}
						onselection={() =>
							(picked = states[i]!.selectedIdentities().map((identity) => String(identity[0])))}
					/>
				</section>
			{/if}
		{/each}
	</div>
</main>
